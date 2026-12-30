# 双路融合在三套公开检索数据上的表现

在本轮保留的 1,123 问上，普通查询的三库等权宏平均 nDCG@10 从上一版的 0.56167 升至 0.56667。配对差值 +0.00501，95% 区间 [0.00079, 0.00931]。相对固定等权 RRF 的差值为 +0.00813 [0.00323, 0.01326]。这些问题来自此前已有汇总的公开集，只能说明本轮独立于开发分割的回放表现。

## 哪些指标改善了

各库各模式的 nDCG@10 点估计均高于两种融合对照。对上一版的逐库区间只有普通查询的 NFCorpus 和语义查询的 EcomRetrieval 完全高于零。区间来自按问题配对的 10,000 次有放回重采样，未按多重比较校正。两种模式使用同一批问题。

| 模式 | 语料与问题数 | 词法 | 向量 | 固定 RRF | 上一版 | 本轮 | 对上一版的差值与 95% 区间 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 普通 | EcomRetrieval 500 | .54300 | .54948 | .58859 | .59843 | .59998 | +.00155 [−.00556, .00873] |
| 普通 | SciFact 300 | .69287 | .70815 | .72913 | .73209 | .73899 | +.00689 [−.00251, .01658] |
| 普通 | NFCorpus 323 | .32144 | .34212 | .35791 | .35448 | .36105 | +.00657 [.00193, .01146] |
| 语义 | EcomRetrieval 500 | .54300 | .53805 | .58041 | .58041 | .59873 | +.01832 [.01045, .02685] |
| 语义 | SciFact 300 | .69287 | .71018 | .72911 | .72898 | .73458 | +.00560 [−.00445, .01583] |
| 语义 | NFCorpus 323 | .32144 | .34439 | .36009 | .36009 | .36268 | +.00259 [−.00130, .00654] |

| 三库等权宏平均 | 固定 RRF | 上一版 | 本轮 | 对上一版的差值与 95% 区间 |
| --- | ---: | ---: | ---: | --- |
| 普通 nDCG@10 | .55855 | .56167 | .56667 | +.00501 [.00079, .00931] |
| 普通 Hit@1 | .49812 | .50710 | .52194 | +.01484 [.00281, .02718] |
| 普通 Recall@10 | .59315 | .59145 | .59208 | +.00064 [−.00392, .00544] |
| 语义 nDCG@10 | .55654 | .55649 | .56533 | +.00884 [.00429, .01343] |
| 语义 Hit@1 | .49278 | .49175 | .51232 | +.02057 [.00852, .03264] |
| 语义 Recall@10 | .59623 | .59629 | .59909 | +.00280 [−.00062, .00682] |

首位命中率改善较明确。普通查询比上一版多命中 14 问，语义查询多 26 问。宏平均按库等权，所以与逐题合并比例略有差异。普通商品集 Recall@10 从 .750 降到 .748，语义 NFCorpus 从 .17442 降到 .17349。普通宏 Recall@10 也低于固定 RRF。没有一致提升召回的证据。

普通模式用原文、向量权重 1。语义模式用改写后的独立向量，保留真实路由值。1,123 问中有 977 问自动调整至 1.65，136 问保留 1，10 问降至 0.55。手动非默认权重与跨语言降权继续按固定 RRF 计算。两种模式分别按同一候选池比较。新策略共用原有证据和字面保护，不增加向量调用或文档读取。

[完整结果](./results.json) 含逐库分数、权重计数，对两种融合基线逐指标的配对区间和胜平负。[开发集](./development.json)、[协议](./protocol.md) 和 [冻结校验](./lock.json) 分别记录选参依据、隔离条件、实现和候选摘要。尚未验证其他编码器、近似向量索引、真实用户日志或端到端问答效果。

## 融合开销

在 1,037 个开发问题上单独计时，包含合并、排序和字面保护。每轮已把候选读入内存，预热 6 轮后新旧交替跑 30 轮。普通查询每轮平均每问耗时的中位数由 14.019 升至 16.135 微秒，语义由 12.711 升至 16.130 微秒。[原始计时](./timing.json) 保留各轮结果。机器负载影响微基准，不含检索与模型耗时。

## 复现

从源码目录执行。此次为 Windows x64、Node 24.16.0，使用项目锁定依赖和 CPU q8 模型。安装项目依赖后，按[数据准备](../README.md)准备 EcomRetrieval 的三个原始 Parquet 文件，并在独立数据目录安装 hyparquet 1.35.1。英文使用原始 [SciFact](https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip) 和 [NFCorpus](https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/nfcorpus.zip) ZIP。

准备 [BGE-zh](https://huggingface.co/Xenova/bge-small-zh-v1.5) 与 [BGE-en](https://huggingface.co/Xenova/bge-small-en-v1.5/tree/ea104dacec62c0de699686887e3f920caeb4f3e3) 各自的 config.json、tokenizer.json、tokenizer_config.json、onnx/model_quantized.onnx。[加载器](./data.mjs) 逐文件验证 SHA256。收集器禁止远程模型，默认从头编码。本轮中文复用了[上轮精确核验](../semantic-retrieval/ecom-dense.json)的语料和单查向量。持有该缓存者可在 ecom 命令末尾追加其路径，收集器强制校验 old/scale.sqlite 与 vectors.bin。

以下路径均为示例。先创建空目录 /work/pools，预留数据库空间。收集器会创建各库子目录，写入包含公开原文与标签的本地回放文件。源码包仅附汇总。

```sh
node benchmarks/p2-fusion/collect.mjs ecom /data/ecom /models/bge-small-zh-v1.5 /work/pools/ecom
node benchmarks/p2-fusion/collect.mjs scifact /data/scifact.zip /models/bge-small-en-v1.5 /work/pools/scifact
node benchmarks/p2-fusion/collect.mjs nfcorpus /data/nfcorpus.zip /models/bge-small-en-v1.5 /work/pools/nfcorpus
node benchmarks/p2-fusion/evaluate.mjs /work/pools dev /work/dev.json
node benchmarks/p2-fusion/evaluate.mjs /work/pools lock /work/check.json
node benchmarks/p2-fusion/evaluate.mjs /work/pools test /work/test.json
node benchmarks/p2-fusion/timing.mjs /work/pools /work/timing.json
```

输出文件须不存在。test 会先核对源码及候选摘要与随附 lock.json 一致。若 CPU、运行库或输入差异导致向量浮点结果变化，请先比对 /work/check.json，不可将不同候选的结果归为同一复现。每库候选哈希顺序为开发、保留。评测与计时可在命令末尾追加原工作树路径，逐条断言复现基线与原实现一致，计时则直接加载原实现。本次采用了该方式。省略时使用随附基线复现，计时含包装函数开销。
