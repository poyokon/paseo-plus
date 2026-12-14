# Paseo Plus

[English](README.md) | 简体中文

Paseo Plus 是面向 [Paseo](https://paseo.sh)（`>=0.19.1`）的效率增强插件包，提供分组折叠侧边栏、子仓库选择、Worktree 根目录配置、常用提示词、下一步提示词预测、全会话 Token 与速度大盘、会话指纹核对及软件工厂多岗位流水线协同能力。

## 功能概览

- **分组折叠侧边栏视图** 在 **Settings → Sidebar → Sidebar view** 选择「分组折叠项目视图」。顶部显示未读、运行中、最近和置顶工作区。可快速归档、撤销归档或搜索项目。支持按名称前缀或目录路径分组。没有未置顶工作区的顶层分类整体归入空闲区，折叠偏好按设备保存。
- **Workspace 子仓库选择**：在普通目录项目的新建工作区页面直接选择项目根目录下或 `app` / `apps` 子目录中的子 Git 仓库，并支持本地目录或独立 Worktree 隔离。
- **Worktree 默认根目录**：在 **Settings → Plugins → Worktree 位置** 修改默认 worktree 根目录（修改后需手动重启 daemon 生效）。
- **常用提示词** 将模板保存到 `prompt-bookmarks.json`，可从输入框快捷插入，卸载插件后仍保留。
- **临时加密输入** 可从输入框或 `/secret` 打开。在会话中插入凭据占位符，执行命令、写入文件或生成临时文件前，先在面板里核对并确认本次请求。
- **Next Prompt** 在每轮结束后自动建议后续提示词，也可通过 `/next` 手动触发。在设置中选择支持的命令行工具或兼容 OpenAI 的 HTTP 接口。
- **全会话 Token 与实时速度大盘** 按服务商展示近 30 或 60 分钟的输出速度，汇总今日及近 7、30、90 天的 Token 用量，并提供分时分布和配额历史。
- **会话指纹** 对照声明的模型、运行时信息和服务商原始日志，维护 14 天的耗时与用量统计基线。
- **软件工厂** 在新建 Workspace 的 **What to launch** 列表注册直连 **软件工厂** 入口，并提供 Workspace 施工看板面板、全局总览屏、侧边栏状态徽章与 `/factory` 快捷入口。按「需求入场 → 设计分析 → 研发实现 → 测试验收 ↺ 返工修复 → 内部交付 → 确认发布门禁 → GitHub 评审 → 合并 PR 与清理 Worktree 门禁」驱动本机配置的各岗位 Agent Profile，支持实时查看当前处理人、右侧分屏打开岗位对话以及发布与收尾强人工门禁。

## 安装

在已启用插件的 Paseo daemon 上从 GitHub 安装：

```sh
paseo plugin install github:poyokon/paseo-plus
```

或从本地源码目录安装用于开发调试：

```sh
git clone https://github.com/poyokon/paseo-plus.git
cd paseo-plus
npm ci --ignore-scripts
npm run check
paseo plugin install "$PWD"
```

本地修改后运行检查并热重载插件：

```sh
paseo plugin reload paseo-plus
```

## 开发验证

需要 Node.js `>=22`（CI 默认在 Node 24 验证）：

```sh
npm ci --ignore-scripts
npm run check
```

目录结构：

- `index.client.tsx` 与 `client/`：跨平台 React Native 客户端界面（桌面、Web、iOS、Android），禁止引入 `server/` 或 `node:*` 模块。
- `index.server.ts` 与 `server/`：Daemon 侧 RPC、事件订阅、生命周期 Hook、日志解析与本地存储，禁止引入 `client/`、`react` 或 `react-native`。
- `shared/`：双端共享的 Zod 契约、设置 schema 与纯常量。

## 本地数据与隐私说明

- 默认数据目录为 daemon 运行账户主目录下的 `.paseo-plus` 文件夹，可通过 `PASEO_PLUS_DATA_DIR` 更改。其中保存 `prompt-bookmarks.json`、`live-speed.json`、`token-stats.json`、`quota-history.json`、`session-fingerprint.json` 和 `factory-runs.json`。偏好设置由 Paseo 按主机或设备保存。
- 守护进程在内存中为每条凭据单独生成密钥并加密保存。名称和字段名会出现在聊天中，请勿填写敏感内容。凭据默认 15 分钟后过期，撤销、关闭或归档会话、卸载插件都会移除凭据。
- 只批准可信操作。经确认的命令会通过环境变量或标准输入获得明文，可能保存或发送这些内容。输出脱敏不能覆盖所有情况。插件运行期间会清理到期的临时文件，明确保存的文件在撤销后仍会保留。开启一次性明文读取后，明文可能进入聊天记录。
- 会话指纹仅持久化数值统计摘要与归属元数据，不保存提示词或回复原文。
- Next Prompt 默认启用。它会对近期会话片段中的常见凭据和已配置的 API 密钥进行脱敏，再发送到设置选定的后端（默认为 `antigravity-cli`）。配额刷新使用 Paseo 宿主的用量接口。

## 许可证

本项目基于 [Apache License 2.0](LICENSE) 开源。
