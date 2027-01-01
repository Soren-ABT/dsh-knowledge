# 在 DSH 内使用 Hugging Face 模型

在「设置 → 本地模型」中可以直接下载嵌入模型、重排模型或分词器。第一次安装公开模型需要能访问 Hugging Face、可信镜像或本机文件服务。下载和推理都在运行 DSH 的主机上完成，无需安装 Ollama、Python、Hugging Face CLI 或额外的常驻推理服务。只用关键词检索可以跳过全部模型安装。

[English quick start](#english-quick-start) · [运行时维护](./local-runtime-maintenance.md)

## 先试一个模型

1. 打开「设置 → 本地模型」。用中文资料做检索时，可以先下载内置的 `Xenova/bge-small-zh-v1.5`。要试其他仓库，进入「从 Hugging Face 添加模型」，选用途并填写 `owner/model`。例如选「嵌入模型」，填 `Xenova/all-MiniLM-L6-v2`。只填仓库 ID，省去网址、分支和文件名。
2. 核对模型卡、许可和磁盘空间。信任该仓库后勾选确认，点「下载并验证」。文件就绪后会显示实测维度和池化方式。模型空闲后可释放内存，磁盘上保留已下载的文件。
3. 打开知识库的模型设置，选择本地嵌入和已就绪的模型，保存后导入一份短文档，用检索测试核对结果。若要加一轮重排，可以下载 `Xenova/bge-reranker-base`，再在重排设置中选用它。
4. 断开下载源后重启 DSH，点模型卡片上的「重新验证」。自检、分词预览、使用已缓存本地模型进行索引和检索都不会触发模型下载。缺文件时可主动重试下载。没有可用向量时仍可选择关键词检索。

**已有 Ollama 或 API 向量的知识库**请先下载并验证新模型，再用「重建知识库」创建采用本地模型的副本。检查副本的文档数量和常用查询，确认后再调整对话的调用范围。原库和 Ollama 模型由你保留或移除。旧索引依据服务商和模型 ID 区分向量。同一 ID 下替换权重、分词规则或池化方式时，即使维度相同，也应重新生成向量。请保留可供重建的原件。

## 选择用途

| 用途 | 仓库要求 | 插件如何处理 |
| --- | --- | --- |
| 嵌入模型 | 兼容 Transformers.js 的 q8 ONNX 特征提取模型，通常包括 `config.json`、分词文件和 `onnx/model_quantized.onnx` | Qwen3 用最后一个 token，BGE/BCE 用 CLS，其余默认取均值。自检核对两段文本的向量数量、维度、有限值和差异。 |
| 重排模型 | 支持句对输入，每对输出一个 logit 的 q8 ONNX 交叉编码器 | 自检用中文问题比较相关与无关段落，确认分数有效且相关段落排在前面。仅支持其他语言的模型可能无法通过。 |
| 分词器 | 与 Tokenizers.js 兼容的 `tokenizer_config.json` 和 `tokenizer.json`，大小上限分别为 2 MiB 和 32 MiB | 独立下载这两个文件，在本地线程中验证并试分词，无需权重。可与同 ID 的嵌入或重排模型共存。 |

自定义模型处于实验阶段。自检能验证运行兼容性，实际召回质量还要用自己的查询检查。请对照模型卡核对任务、池化、文本前缀、输入长度和语言。插件不执行仓库提供的自定义代码，不负责转换 PyTorch、Safetensors 或 GGUF，也不提供通用聊天模型推理。两个需要权重的用途共用缓存路径，同一仓库 ID 只能登记其中一种。

## 分词预览与严格计数

在「从 Hugging Face 添加模型」选「分词器」，例如填 `Xenova/bge-small-zh-v1.5`。就绪后在卡片内输入文本并点击「预览分词」。文本只在点击后发给 DSH 主机。最多输入 8192 个 UTF-16 代码单元，结果包括完整 token 数以及前 128 个 token 和 ID，不添加特殊 token。

下载分词器不会改变已有预算。若希望知识工具按目标模型计数，选择和**实际使用的模型**匹配的可信分词器，复制卡片的「分词器目录」。在启动 DSH 的环境中设置 `DSH_KNOWLEDGE_TOKENIZER_DIR` 为这个绝对路径，然后重启 DSH。也支持自行准备的普通目录，其中要有上述两个 JSON 文件。Windows PowerShell 当前会话示例中，先将示例路径换成卡片显示的完整路径。

```powershell
$env:DSH_KNOWLEDGE_TOKENIZER_DIR = 'E:\Models\.dsh-tokenizers\example'
```

搜索、锚定续读、证据块和自动背景会复核可见文本，聊天外层格式和工具定义另计。设置无效会报错。缓存迁移后需更新路径，同路径替换分词器后也请重启。删除该分词器前先取消此变量并重启，即可恢复估算。

## 下载来源和缓存

- 嵌入、重排和分词依次使用「下载源、缓存和内存设置」中的镜像、宿主的 `HF_ENDPOINT` 或 [Hugging Face 官方源](https://huggingface.co/)。可用可信的 HTTPS 地址，可带路径前缀。本机 HTTP 仅允许 `localhost`、`127.0.0.1` 和 `[::1]`。地址不能含口令、查询参数或片段。按需配置 `HTTPS_PROXY`、`HTTP_PROXY` 和 `NO_PROXY` 后重启，本机回环请求直接连接。
- 使用公开仓库无需填写密钥。独立分词下载不会读取 Hugging Face 令牌。权重下载沿用 Transformers.js 对官方源的认证逻辑。请勿把访问令牌写进仓库 ID 或镜像地址。镜像需要提供 Hub 的 `/{owner}/{model}/resolve/{revision}/{filename}` 路径，支持返回文件内容。
- 下载从仓库的 `main` 开始。若服务端返回有效的 `x-repo-commit`，后续请求会使用该提交，遇到版本冲突会停止。模型卡片可展开「仓库提交」查看完整版本。旧缓存或未提供版本号的镜像可能没有这项记录。独立下载分词器和权重时，建议核对它们各自的版本。重新安装时上游可能已经更新。
- 大文件中断时，若服务端提供字节范围、长度和强 ETag，插件会在本次传输中有限重试，并核对文件标识、长度和范围。取消下载、退出 DSH 或服务端不支持续传时，下一次下载可能需要重新传输。
- 默认缓存是 `$DSH_HOME/cache/dsh-knowledge/local-models`，未设置 `DSH_HOME` 时位于 `~/.dsh` 下。权重位于 `owner/model`，分词器位于 `.dsh-tokenizers`，自定义列表沿用 `.dsh-rerank-models.json`。备份请包含隐藏文件。不要把普通文档目录用作模型缓存。
- 仅保存新目录会切换位置。要同时带走已安装模型，请停止导入、等下载或验证结束，再使用迁移。已有的同名目录会保留，冲突项仍在原处。迁移后核对模型列表并按需重新验证。分词器校验文件摘要，权重就绪记录使用文件路径、大小和修改时间，不能代替来源真实性校验。
- 遇到缓存损坏时先备份，再用「重新验证」检查。若仍失败，删除受影响用途并重新下载。删除会移除对应文件和未完成的暂存，实验性模型还会取消登记。删除分词器不会删除同 ID 的嵌入文件。
- 这里的离线保证仅覆盖上述三个本地任务。网页导入、聊天、远程处理器、图片描述、Ollama 和其他远程提供商按各自配置工作。OCR 与 MinerU 另有安装和下载流程。完整插件会安装本地推理库，模型权重按需获取。

## 管理接口

使用现有 DSH 宿主会话访问下列路径。注册会启动下载，调用方应先获得用户确认。用 `kind` 指定 `embedding`、`reranking` 或 `tokenizer`，用 `id` 指定仓库。下载请求返回当前状态，后续读取列表确认 `status=ready` 且 `health=healthy`。

| 操作 | 方法和路径 | JSON 请求体或查询参数 |
| --- | --- | --- |
| 列表 | `GET /knowledge/local-models` | 无 |
| 注册并下载 | `POST /knowledge/local-models/custom` | `{"id":"Xenova/all-MiniLM-L6-v2","kind":"embedding"}` |
| 离线验证 | `POST /knowledge/local-models/self-test` | `{"id":"Xenova/all-MiniLM-L6-v2","kind":"embedding"}` |
| 分词预览 | `POST /knowledge/local-models/tokenize` | `{"id":"Xenova/bge-small-zh-v1.5","text":"发票审批"}`，需先登记分词器 |
| 下载或取消 | `POST /knowledge/local-models/download` 或 `POST /knowledge/local-models/cancel` | `?model=Xenova%2Fbge-small-zh-v1.5&kind=tokenizer` |
| 删除 | `DELETE /knowledge/local-models/remove` | 同上，务必核对用途 |

旧客户端省略 `kind` 注册时沿用重排语义。其他省略用途的管理请求只匹配权重。分词预览始终使用独立分词器。

## English quick start

Open **Settings → Local Models**. Download a built-in model or choose **Add a model from Hugging Face**, pick a task and enter a trusted repository ID such as `Xenova/all-MiniLM-L6-v2`. After validation, select the local embedding or reranker in the knowledge base settings. Test your own queries. Rebuild an existing vector library as a copy when changing the provider, weights or tokenizer. A matching vector width alone does not make old vectors compatible.

Embeddings and single-logit cross-encoders require compatible Transformers.js q8 ONNX exports. Embedding pooling uses the last token for Qwen3, CLS for BGE/BCE, and mean otherwise. The reranker probe uses a Chinese query. Custom models are experimental. Models that require repository code or a different runtime need a compatible export. Ollama is optional. Public models require no API key.

For tokenization alone, select **Tokenizer**. Only `tokenizer_config.json` and `tokenizer.json` are downloaded. Preview sends text to your DSH host on demand and shows the full count plus the first 128 tokens and IDs without special tokens. To use this tokenizer for visible knowledge-tool budgets, set `DSH_KNOWLEDGE_TOKENIZER_DIR` to the trusted absolute directory shown on its card, then restart DSH. Update that path after moving the cache. Unset the variable to restore estimates.

Downloads use the saved HTTPS mirror, then `HF_ENDPOINT`, then the official Hub. Local HTTP is supported on loopback. Explicit downloads may resume a broken stream when the server returns matching strong validators and byte ranges. Restarting the host may require starting over. Local checks, indexing and retrieval use cached model files only. Other enabled providers and URL imports have their own network behavior. See [runtime maintenance](./local-runtime-maintenance.md) for reproducible offline checks.
