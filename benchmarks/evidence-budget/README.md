# 检索证据与上下文预算

这组离线测试关注模型实际读到的文字。它同时记录原始命中文档、带来源的答案片段、重复文本、输入规模和延迟。所有人名、产品、地点和数据均为虚构。 [实测结果、局限与设计参考](./findings.md)另列本地分词结果和首次测试数据。

## 运行

需要与仓库匹配并已编译的 DSH SDK。在插件源码目录完成构建后运行以下命令。

```sh
node build.mjs
node scripts/benchmark-evidence-budget.mjs --native --check
node scripts/benchmark-evidence-budget.mjs --challenge --native --check
node scripts/benchmark-evidence-budget.mjs --workplace --native --check
node scripts/benchmark-evidence-budget.mjs --transfer --native --check
node scripts/benchmark-evidence-budget.mjs --native --per-query > candidate.json
```

用同一份脚本和题目比较两个已构建的目录。每个目录都需要自己的 `lib` 和配套的 SDK 依赖。对尚不支持 `knowledge_search.maxTokens` 的旧版省略 `--native`。

```sh
node scripts/benchmark-evidence-budget.mjs --root ../before --per-query > before.json
node scripts/benchmark-evidence-budget.mjs --root ../after --native --per-query > after.json
```

脚本在独立临时目录中创建 SQLite 库，结束后清理。宿主元数据和 Web 服务由测试替身提供。实际文档导入、分块、查询和渲染由目标版本执行。词法模式无需下载模型，也不发送文档或提问给外部服务。

### 使用本地分词器复核

可选参数 `--tokenizer` 接受本地目录。目录须包含可信的 Hugging Face 格式 `tokenizer.json` 和 `tokenizer_config.json`。缺少文件或分词器不兼容时，脚本会报错。比较版本时请使用相同的两个文件和相同的分词库版本。

```sh
node scripts/benchmark-evidence-budget.mjs --root ../before --tokenizer /data/tokenizer > before.json
node scripts/benchmark-evidence-budget.mjs --root ../after --native --check --tokenizer /data/tokenizer > after.json
```

脚本复用目标版本 `@huggingface/transformers` 依赖的 `@huggingface/tokenizers`，只解析本地 JSON。每种模式计时完成后对首轮实测原文分词，关闭附加特殊 token，不应用聊天模板或模型长度截断，不运行仓库中的模型代码。报告内 `tokenizer` 包含两个文件的 SHA-256。各模式的 `tokenizerTokens` 对应有答案题总量，`maxTokenizerTokens` 对应全部题目中单次最高数量。`noAnswer`、`schemas` 和逐题记录另列各自的 `tokenizerTokens`。

保留原始来源 ID 有助于测量引用成本。新建数据库时随机生成的 UUID 可能让实测分词数量略有不同。原文分词量可能高于预算所用的启发式估算。`tokenizerOverLimit` 列出本地分词量超过对应 `estimatedLimit` 的题号，含无答案题。回归门槛仍根据估算核对，具体 API 的消息封装、分词实现和账单可能与本地复核不同。

## 固定题集

默认 `development` 题集含 35 份中英文文档，24 道有答案的题要求共 34 处原文，6 道题缺少确切答案。有答案的每类各含两道中文题和两道英文题。题目只输入原句。

| 题号前缀 | 重点 |
| --- | --- |
| `tail` | 长日志末尾的负责人、时间、周期或故障原因 |
| `version` | 新旧政策、规格差异、同前缀型号 |
| `split` | 同一文档内相距较远或分属两节的答案 |
| `pair` | 两个独立来源的数值或条件 |
| `copy` | 相似通知中的不同补贴上限和保留期限 |
| `lookup` | 表格中的指定行、主题反复出现的长记录 |
| `absent` | 不存在的型号、季节或缺少报价的相关材料 |

脚本校验题集 SHA-256、标签原文在语料中的唯一归属以及题目和标题未泄露答案。比较前先核对报告里的 `sha256`。本题集可用于开发和回归，无法代表独立真实业务测试。

### 额外挑战题集

`--challenge` 切换到独立编写的 34 份虚构文档和 26 道问题。18 道有答案题需要 24 处原文，另有 8 道无答案题。长文中穿插临时例外和新旧条款，表格中需要选中目标行及相应列。跨文档题包括分别对比两份规定，以及先识别寄存点或供应商、再找出其位置。四道题只有标题能确认请求的主体。

挑战题集在首轮优化后才用于检验。第一次运行后，开发者查看了失败案例，用于改进表格截取等行为。后续结果仅作回归测试，不能继续视为未经查看的留出测试。按 `JSON.stringify({ documents, questions, titleRequired })` 序列化的原始题集 SHA-256 为 `57ac8f8589499c9758aabd5be5df03a25e4b8e6db0aa21fa28db06178c373683`。

挑战题的 `titleAndBody` 复用正文计分，并在四道 `title-*` 问题上额外要求完整标题和对应答案同时出现在同一来源标记下。回归门槛采用该严格口径。原有的 `complete` 和 `prefix` 仍按来源 ID 与正文计分，便于识别标题丢失和正文丢失的区别。

### 办公材料与叙事材料

`--workplace` 使用 41 份虚构办公记录、16 道有答案题和 7 道无答案题。27 处证据涵盖不同版次的会议纪要、表格、审批、合同和例外条件。三道题需要核对标题。首次运行后检查过付款条款的关联与误注入，后续视为开发数据。

`--transfer` 使用 30 份公共导览和口述记录、16 道有答案题和 8 道无答案题。19 处证据包括跨段解释和近义转述。题目、标注和语料在首次运行前冻结。随后根据失败案例修改了英文虚词处理、预算分配与自动注入条件。首次结果和后续回归结果分别报告。

四组互斥，完成构建后可用 `npm run benchmark:budget` 顺序执行全部检查。来源与题目摘要由同一脚本在每组执行前校验。

## 计分

- `manual` 通过宿主原生工具执行器调用 `knowledge_search`，设置 `topK=5`、`mode=lexical`。从 `result.value.hits` 统计文档召回，从 `result.content` 读取模型可见文字。
- `automatic` 通过宿主 `agent/pre-step` 处理已接收的用户消息。每次调用使用新会话，只计入自动附加的 `dsh-knowledge` 消息。未附加时按零 token 和零覆盖计算。
- `--native` 额外在工具调用参数中传入 256、640、1280 三种 `maxTokens`。各档独立执行查询。若工具支持 `fullContext`，脚本还会在同一版本启用该选项再测一轮，便于单独比较渲染策略。每个模式的 `prefix` 只检查既有输出前若干估算 token 的原文覆盖，便于观察信息在长回答中的位置。裁出的前缀不会发给模型。
- `documentRecallAt5` 按题计算前五条结构化结果覆盖的目标文档比例，再对题目求平均。`visibleDocumentRecall` 只考虑实际可见的 `docId` 来源标记。`visibleSpans` 要求原文完整出现在相应来源标记之后、下一标记之前。`visibleRecall` 对每道题中可见的答案片段比例求平均。`complete` 统计找齐该题全部证据的题数。`--per-query` 中的 `visible` 布尔数组与题目的标签顺序一致。
- `tokens` 和 `meanTokens` 统计有答案问题的完整模型可见文字，含查询回显、来源和提示。使用项目的 `estimateContextTokens`，按 CJK 约 1.5 个字符、其他文字约 4 个 UTF-16 代码单元估为一个 token。具体模型的分词、消息封装和缓存计费可能不同。`spansPerThousandTokens` 为每千个估算 token 的可见答案片段数。需结合完整率判断，避免遗漏答案时效率虚高。
- `repeatedSourceFraction` 用长度为 32 个 UTF-16 代码单元的滑动窗口匹配原文。仅计入能在语料中完整找到的窗口，在每次响应内记录首次出现后的重复次数，再汇总有答案问题的重复次数 `repeatedSourceShingles` 与匹配总数 `sourceShingles` 之比。该比值能发现原样重复的段落，也可能计入材料本身的相似措辞，无法识别意译。
- `noAnswer` 单列无答案问题的 token、出现来源的题号及自动注入的题号。显式检索允许返回邻近资料。背景被注入并不意味着模型会产生错误回答。`maxTokens` 取全部题目的单次最高估算值。
- `schemas` 取 `ctx.tools.schemas()` 中名称以 `knowledge_` 开头的模型可见工具定义，紧凑 JSON 序列化后统计 UTF-8 字节数与估算 token。总数包含数组括号和分隔符，`byTool` 单独序列化每个工具。具体请求会受宿主工具选择和模型提供方封装影响。该项与检索输出分开计算。
- 每种模式先对整个题集预热一轮，再顺序执行三轮。首轮实测用于计算质量和 token，三轮的全部调用均用于延迟的第 50 和第 95 百分位，默认题集 90 次，挑战题集 78 次。计时覆盖工具执行和渲染，或自动预处理及折入消息。导入、建库、指标统计及模型生成均不计时。

## 回归检查

所有运行均检查文本编码、显式工具调用是否成功以及单次输出是否符合估算 token 上限，包括预热轮和无答案题。默认显式检索上限为 8192，自动上下文上限为 640。若指定 `--native`，脚本也逐次检查传给工具的上限。同一题的所有显式调用须保留完全相同的结构化分块 ID 和顺序。

`--check` 用于新版本。门槛按每组语料单独执行。显式检索每档都必须在前五项结构化结果中保留全部目标文档。默认和 `fullContext` 必须找齐全部题目的证据。使用预期标注的题目还要找到与正文同源的完整标题。对照版本为 `6be6916`，时间与具体分词器的计数不参与门槛。

| 题集 | 对照版显式 / 自动估算 token | 默认显式至少节省 | 自动至少找齐 | 无答案最多注入 | 256 / 640 / 1280 至少找齐 |
| --- | ---: | ---: | ---: | ---: | ---: |
| development | 28,606 / 6,937 | 50% | 24 | 0 | 24 / 24 / 24 |
| challenge | 23,835 / 5,436 | 50% | 18 | 0 | 18 / 18 / 18 |
| workplace | 22,145 / 5,602 | 50% | 16 | 0 | 16 / 16 / 16 |
| transfer | 17,950 / 7,907 | 25% | 11 | 2 | 10 / 15 / 16 |

所有题集的自动注入估算总量都须比对照版至少下降 10%。成本门槛只用有答案题，避免仅靠拒答降低计数。报告单列无答案题成本。
