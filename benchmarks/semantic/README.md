# 中文混合检索与自动证据复验

这套脚本运行实际构建的插件、SQLite 和本地 ONNX 模型。第二步把同一份原文、文档向量和查询向量交给独立 Python 进程做框架对照。Python 包只用于评测，不是插件运行依赖。

## 自动检索的启用条件

全局与参与库都启用自动检索，使用混合模式和同一个明确指定的本地嵌入模型，库权重需要大于零。先完成模型下载、文档索引和一次显式查询。模型冷启动或正在忙时允许使用词法路径。显式选择自带的 `local:Xenova/bge-reranker-base` 并完成自检后，自动路径可以借用空闲的驻留重排进程。模型释放后不会为这次后台请求重新加载。冷启动、繁忙、配置变化和超时需要分开观察。

自动双路使用原始词法和余弦分数判断候选。仅凭融合排名不能通过。候选仍需满足主题、标识符、量词和正文条件。重排只对已通过门槛的证据生效，使用现有的 0.3 分数下限。这项分数没有针对特定行业语料做概率校准。一般词法路径继续遵守显式配置的远端重排设置。

对直接询问联系方式、费用、数量、日期、时间等具体信息的请求，自动路径会核对裁剪后的正文。来源标签和标题中的数字无法单独满足检查。明确写明不提供某项服务也可以构成回答。此检查依赖文本特征，仍可能混淆同一主题下的不同对象，或因省略单位而漏掉答案。手动检索不受此限制。

## 复验数据

使用新建的输出目录。问题、向量和摘录均可能包含私有信息，建议在本地单独保存。每篇文档限制为生产分块后恰好一个块，标题唯一，题目使用唯一字符串 ID。每个证据对象标一种文档及全部需要的连续原文。无答案样本使用空的 `gold` 数组。以下是输入格式示例。

```json
{
  "documents": [
    {"id":"d1","title":"会务安排","text":"材料补投后请在三日内确认收件。"}
  ],
  "queries": [
    {"id":"q1","kind":"细节","query":"补投材料后何时应确认收件？","gold":[{"docId":"d1","spans":["三日内确认收件"]}]},
    {"id":"q2","kind":"无答案","query":"补投材料的传真号码是多少？","gold":[]}
  ]
}
```

完整横评需要多篇不同文档，确保显式重排实际执行。脚本遇到通道缺失、意外降级或未执行重排时会终止。上面的单文档只演示格式。

## 执行

在仓库根目录使用已配置好 DSH SDK 和依赖的 Node 运行环境。模型根目录应含 `Xenova/bge-small-zh-v1.5` 与 `Xenova/bge-reranker-base` 两个目录，各含 config.json、tokenizer.json、tokenizer_config.json 和 onnx/model_quantized.onnx。脚本把它们复制到临时目录，记录 SHA-256。请先校验模型来源和文件完整性，离线复验时使用禁网环境。

```sh
node build.mjs
node benchmarks/semantic/score.mjs strip labels.json input.json <预先记录的题本SHA256>
node benchmarks/semantic/run.mjs input.json <本地模型目录> out . strict --resident
python -m pip install -r benchmarks/semantic/requirements.txt
python benchmarks/semantic/frameworks.py out/vectors.json out/external.json
node benchmarks/semantic/score.mjs score labels.json out/report.json out/predictions.json out/external.json
```

Python 对照在独立的 CPython 3.10 虚拟环境验证。对上一版本使用 `node benchmarks/semantic/run.mjs input.json <本地模型目录> before-out <旧版本构建目录>`，将该结果文件追加到 score 命令末尾。导出向量按输入顺序排列，以排除 SQLite 重建时的随机 ID 差异。缺少驻留证据评分接口的版本需省略 `--resident`。只测自动路径可传 `--auto-only`。开发模式 `pilot` 支持多块文档，省略向量导出，不能直接参与单块横评。

## 计分及横评边界

- 所有可答题按二值文档相关度计算 nDCG@5、Hit@1、宏平均 Recall@5 和全部文档进入前五的题数。重复结果只计第一次。
- 自动证据必须在最终送出的引文正文内逐字覆盖对应文档的全部标注，错文档或仅检索命中不得分。可见片段数、含标注的来源条数和无答案注入数单独报告。注入不代表模型编造了回答。
- [Haystack](https://docs.haystack.deepset.ai/docs/documentjoiner) 使用内存 BM25Okapi、余弦和 DocumentJoiner RRF，过滤没有任何词项交集的补位文档。2.18.0 保留内存向量并断言每题稠密通道长度。[Qdrant](https://qdrant.tech/documentation/search/hybrid-queries/) 用客户端内存模式，预取稀疏 BM25 点积与稠密余弦，使用原生 RRF。两个外部框架均使用中文二元组及小写英文数字，词法和向量各取 20。各自保留融合常数。另以 [FAISS IndexFlatIP](https://github.com/facebookresearch/faiss/wiki/Faiss-indexes) 做归一化纯向量对照。
- 插件计时包括真实单题编码和服务处理，外部框架使用已计算向量。两者的延迟不能直接排名。Qdrant 本地模式不代表独立服务器吞吐。额外使用 BGE 的成绩单列。合成短文档不能替代多人标注、长文档、图片表格或真实工作流评估。

## 可选的逐项证据核验

部署方可在可信宿主设置 `evidenceVerifierBaseIds`、`evidenceVerifierBaseUrl`、`evidenceVerifierModel`、`evidenceVerifierApiKey`。第一项为逗号分隔的完整库 ID，默认空，不支持星号。服务运行时也可调用 `registerEvidenceVerifier`，返回值为撤销函数。浏览器配置无法启用该选项。所有参与库都必须列入允许范围才会进入核验路径。参与库中存在未列入的库时继续使用常规自动检索及其独立的重排配置。需强制逐项核验时，请只选中已授权的库。

启用前请确认数据传输范围。第一次调用只发送当前问题及其分句，第二次还会发送分解结果、至多 16 个初选和 4 个补检片段（初选上限原为 12，升级前请复核授权范围）、手工文本笔记标题。正文总上限为 24,000 个 UTF-16 单元。服务不附加会话历史、库 ID、导入文件名或网页标题。问题、笔记标题和原文本身也可能含隐私信息。远端需使用 HTTPS。仅允许回环地址使用 HTTP，并强制直连。核验阶段总时限 150 秒，单次 HTTP 时限 120 秒。取消后无法撤回已发出的内容。两次调用均可能计费。

每个问题拆成至多 12 项。对单一结果也可沿本库短材料中的关键词做词法补检。核验器需给出每项的简短答案与依据。不超过 224 个 UTF-16 单元的短文允许整体引用，长文要求原句编号或唯一匹配的逐字引文。服务检查答案非空、编号、引用、当前授权、文档版本、库权重、可见标识符和 640 token 预算。任何一项缺失即放弃整组注入。模型填写的简短答案不会发给对话代理。原文存在并不保证语义判断正确。最终答案由宿主自己的对话模型生成。

官方 DeepSeek 端点默认采用直接输出模式。设置 `evidenceVerifierReasoning: true` 可在证据核验时开启高强度推理。长推理可能耗尽输出预算或超过时限，失败时不会自动追加计费请求。

也可单独设置 `evidenceVerifierReviewMissing: true`，让直接核验明确判定缺证时再进行一次高强度复核。只适用于官方 DeepSeek 端点，需要额外付费。两次核验都使用同一组资料，复核前再次检查权限与版本，最终仍需通过所有本地检查。直接核验给出正面结论、调用失败或两项开关同时开启时不会再追加复核。基准命令附加 `--review-missing` 可测量这一可选策略。

### 运行合成题的云端评测

仅限已授权外发的虚构材料。脚本需要 `ANTHROPIC_BASE_URL` 正好为 `https://api.deepseek.com/anthropic`，并使用宿主传入的 `ANTHROPIC_AUTH_TOKEN`。不要将令牌写进命令行、项目或报告。下列命令使用官方 DeepSeek V4 Pro，每道题通常三次调用，包含独立作答。首次运行请使用新输出目录。

```powershell
node benchmarks/semantic/score.mjs strip labels.json input.json $sha256
node benchmarks/semantic/run.mjs input.json $models out . verified --send-synthetic
node benchmarks/semantic/score.mjs score labels.json score.json out/verified.json
```

逐题审查 `audit.ndjson` 的 `calls`、`validReview`、`error`、`qa` 与 `excerpts`。云端异常也会导致无背景，不能把它当作核验器正确拒答。将人工或独立评阅的正确率与引文可见率分开报告。脚本不会读取现有知识库，输出中仍有完整虚构问题的改写、原文片段和模型答案。

可以用独立的引文检查脚本复核报告。输出路径必须是新文件。

```powershell
node benchmarks/semantic/answer-score.mjs labels.json out/verified.json answer-report.json
```

`complete` 要求全部原文在正确文档的可见片段中。`grounded` 要求回答非空且每条引文能同时回查到可见片段和原文。`covered` 还要求完整核验且所有必要片段都被逐字引用。`verifiedAbstention` 仅统计核验完成、未注入、模型按约定拒答的负例。最终作答是否正确还需按问题含义独立评阅。

## 逐项作答和终审

可信宿主可以使用 `buildAutoRetrieveMessage` 返回的 `answerCheck`。它只存在于核验通过的背景对象上，普通代理的消息内容中不包含它。调用示例见[架构说明](../../docs/architecture.md#checking-answers-in-a-trusted-host)。宿主决定是否发送额外请求、校验授权、处理回答和展示引用。对已经交付的背景，宿主需要在撤权、编辑或取消后停止使用。

测评命令增加 `--audit-answer` 后，V4 Pro 只从实际可见的句子作答。检查器按需求编号绑定来源和中间依据，逐句从本地恢复引文。缺项、同一项重复、指向未显示原文或简单明确算式矛盾的草稿不能直接通过。终审使用同一批可见证据复算并核对原题，可以确认、拒答或提交受相同约束的修订。这个步骤不改变证据覆盖率。检查器不自动证明自然语言推断或单位转换，终审也有出错可能。有资料时共四次模型调用，无资料时三次，不开启缺证复核。请在受控环境中串行运行各组实验。

```powershell
node benchmarks/semantic/run.mjs input.json $models main . verified --send-synthetic --audit-answer
python benchmarks/semantic/frameworks.py main/vectors.json pool.json --depth 16
node benchmarks/semantic/run.mjs input.json $models control . verified --send-synthetic --audit-answer --haystack-pool pool.json
node benchmarks/semantic/answer-score.mjs labels.json main/verified.json main-score.json
node benchmarks/semantic/judge.mjs labels.json grades --send-synthetic main/verified.json control/verified.json
```

Haystack 对照以外部融合的 16 个候选替换首轮结果，保留同一套补检、核验和作答流程。在不同进程中比对同一向量文件的 SHA-256。对照仍会运行插件首轮查询，时延不能解释为 Haystack 原生服务时延。常规 Top5 检索对照仍用默认深度单独运行。

阅卷只应在全部预测锁定后启动。每道可答题需要独立的 `answer` 参考答案字符串，缺证题该字段为 `null`。独立调用的 Flash 模型能看到题目、参考答案、金标原文和待评文本，不能看到系统名、检索日志或分数。相同题目及答案只评一次。结果记录实际返回的模型名。模型阅卷与引用覆盖率需分别查看，格式或结构失败不能作为正确拒答。
