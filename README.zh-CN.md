# DSH Knowledge

在文档库中检索资料，核对回答中的引用，并在原文页面上查看对应段落。可在 DeepSeek Harness 中使用完整插件，也可单独运行知识库服务，或让多个聊天实例连接同一索引服务。

[下载候选版本](https://github.com/averyjohnkucan-arch/dsh-knowledge/releases/tag/v3.0.0-rc.1) · [审查指南](./docs/REVIEW-GUIDE.md) · [English](./README.md)

## 本地试用

可直接下载[预构建服务器](https://github.com/averyjohnkucan-arch/dsh-knowledge/releases/download/v3.0.0-rc.1/dsh-knowledge-server-3.0.0-rc.1.tar.gz)，解压后按 README 中的步骤安装依赖并启动。也可以从源码构建。

使用 Node.js 24.9 或更高的 24.x 版本和 pnpm 11.7.0。首次安装需要联网下载锁定的依赖。演示使用三份临时 PDF 和关键词检索，无需 GPU、模型或 Harness 账户。

```sh
git clone https://github.com/averyjohnkucan-arch/dsh-knowledge.git
cd dsh-knowledge
pnpm install --frozen-lockfile
pnpm run build:server
node deploy/demo.mjs
```

打开终端显示的本机网址。在召回测试中输入 **When can the Aster site open?** 打开 Commissioning.pdf，对照提取文本和原始页面，再核对交接文件和许可文件。5 月 10 日交接后需等待三天，许可于 2026 年 5 月 16 日生效，因此最早开放日期为 5 月 16 日。生成回答还需配置模型。

按 Ctrl+C 结束演示并删除临时数据。持久化部署请参阅[部署指南](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/v3.0.0-rc.1/deploy/README.md)。

## 选择部署方式

| 方式 | 说明 |
| --- | --- |
| 完整插件 | 在同一个 Harness 配置中运行索引、检索工具和管理面板。 |
| 独立服务 | 由知识库服务保存文档、维护索引并提供网页。 |
| 分离部署 | 聊天端使用桥接插件访问共享索引，推理服务可以在其他机器上运行。 |

下载完整插件，在独立的 DeepSeek Harness `0.2.2-rc.5` Web 配置中[设置构建权限](./docs/USAGE.md#12-create-the-profile-and-write-the-build-policy)，再安装本地压缩包。

```sh
dsh plugin --profile web add ./dsh-knowledge-3.0.0-rc.1.tgz
```

重启 Harness 并打开侧边栏中的知识库。分离部署时，聊天端应改用桥接包。两个包使用同一个插件 ID。升级前请备份数据，并先用新配置进行验证。

**v3.0.0-rc.1 是供独立审查的候选版。** 现场验证项目见[审查指南](./docs/REVIEW-GUIDE.md)。

[检索指南](./docs/search-guide.md) · [使用说明](./docs/USAGE.md) · [部署与运维](./docs/it-runbook.md) · [贡献指南](./CONTRIBUTING.md) · [许可证](./LICENSE)

本项目基于 [Soren-ABT/dsh-knowledge](https://github.com/Soren-ABT/dsh-knowledge)，与 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 配合使用。
