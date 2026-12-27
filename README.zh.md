# DeepSeek Harness SSH Toolkit

[![CI](https://github.com/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit/actions/workflows/ci.yml/badge.svg)](https://github.com/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit)](https://github.com/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit/releases/latest)
[![license](https://img.shields.io/github/license/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit)](https://github.com/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit/blob/main/LICENSE)

通过 SSH 在远端机器上运行 DeepSeek Harness。在远端选一个目录作为工作区，shell、读写、
搜索等所有工具调用都在那台机器上执行，DSH 本身仍然跑在你本地。

[中文](./README.zh.md) · [English](./README.md)

![SSH 设置页](./docs/images/settings.png)

**目录：** [亮点](#亮点) · [快速开始](#快速开始) · [使用](#使用) ·
[安装](#安装) · [工作原理](#工作原理) · [已知限制](#已知限制) ·
[常见问题](#常见问题) · [开发](#开发) · [贡献](#贡献)

## 亮点

- **远端工作区，不只是远端 shell。** agent 的 `bash`、文件读写和搜索都在远端执行；
  右侧栏 Files、Terminal、上传和后台任务也都跟着同一个工作区走。
- **直接用上现有 SSH 配置。** 导入 `~/.ssh/config`（含 `config.d`、`Include`），
  支持 `ProxyJump` 链路和 `ProxyCommand`，首次连接确认主机指纹。
- **按工作区切换工具。** 七个工具沿用原名。只读模式禁止远端 Bash 和文件写入。
  在工作区可写模式下，文件工具会检查写入路径，Bash 拥有 SSH 账号的全部权限。
- **跟得上当前 DSH。** 主机存进 0.2 的 storage domain，设置页用 0.2 的 primitives，
  客户端走 Typert；连接池负责重连，文件原子写入，SFTP 不可用时回退到 `exec`。

## 快速开始

```bash
dsh plugin --profile desktop add github:MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit#v1.5.0
```

完全退出并重新打开 DSH。然后打开 **设置 → SSH 连接**，导入配置或添加主机，测试连接，
再新建一个会话。

![空状态与导入](./docs/images/empty.png)

## 使用

### 选择远端工作区

新建会话，选主机，浏览到目录并选中。那个目录就是工作区，agent 之后的所有操作都在那里
执行。侧栏的远程工作区会显示在线/离线圆点、服务器图标和主机名。

目录选择器默认从远端 home 开始，但不会停在那里：可以跳到任意绝对路径，直接去 `/`，
或者回到上一级；跳转前会先在远端校验路径，指向目录的符号链接也能当目录点进去。

### 管理主机

设置 → SSH 连接里可以增删改和测试主机。**从 ~/.ssh/config 导入**会读你已有的那份配置，
包括 `config.d` 和 `Include` 链；缺 `User` 的条目会被标出来，而不是导进来才发现连不上。
跳板机支持 `ProxyJump` 引用（带环检测）或 OpenSSH 风格的 `ProxyCommand`。口令可以填，
但之后不会再回显；推荐用密钥。

新主机第一次连接会显示指纹，之后按 `known_hosts` 校验。

### 文件、终端、上传与后台任务

右侧栏 Files 通过 SFTP 浏览远端目录；Terminal 用 `ssh -tt` 打开远端 shell，走同一条
跳板链。在远端工作区里附加的文件会写进那个目录，`run_in_background` 的后台任务也在
远端执行。删除工作区时，仅清理空的本地占位目录。

## 环境要求

- DSH 0.2.1-rc.4 起的 0.2 版本、0.3.0-rc.5 起的 0.3 版本，或 0.4.0-rc.1 起的 0.4 版本
- Node.js 22 或更高
- 远端 Linux 或 macOS，需启用 `sshd`。DSH 0.3 和 0.4 的文件面板按名称搜索还需要 SSH 主机上有 `rg`。
- 密钥（路径或 ssh-agent）或口令
- 需要跳板时，支持 `ProxyJump` / `ProxyCommand`

## 安装

### 从 GitHub

```bash
dsh plugin --profile desktop add github:MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit#v1.5.0
```

### 从本地 checkout

```bash
git clone https://github.com/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit.git
dsh plugin --profile desktop add ./Deepseek-harness-SSH-toolkit
```

headless web 用 `--profile web`。若 pnpm 报 `ERR_PNPM_ADDING_TO_ROOT`，命令末尾加 `-w`。
装完**完全退出并重启 DSH**。

插件是纯附加的：本地工作区行为不变。要移除：

```bash
dsh plugin --profile desktop remove dsh-ssh-toolkit
```

### 更新

从 **1.4.13** 起，打开 **设置 → SSH 连接**，在页底点击 **检查更新**。
有新版时，点击 **更新到 v…**，查看发布说明、来源和提交号。保存工作并结束远端任务后，
点击 **立即更新**。如果提示重启，请完全退出并重新打开 DSH。

打开设置页时会自动检查 GitHub 最新正式版，结果缓存 6 小时。手动检查会刷新缓存。
插件只更新从本仓库的版本标签或完整提交号安装的副本。DSH 插件管理器负责安装和兼容性检查，
不改 SSH 主机配置。安装失败时会核对原版本，必要时尝试恢复。若自动恢复失败，请在插件页重装原版本。

**从 1.4.12 或更旧版本升级**，或当前版本已被 DSH 拦下时，需要手动安装一次。在 DSH 的「插件 → 添加插件」中输入
`github:MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit#v1.5.0`，或运行下面的命令。
没有插件管理服务的环境也可以用此方式。

```bash
dsh plugin --profile desktop add github:MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit#v1.5.0
```

如果 profile 拒绝覆盖已安装的版本，先移除再加新的。

### pnpm 卡在构建脚本

`ERR_PNPM_IGNORED_BUILDS`（“Ignored build scripts: cpu-features, ssh2”）说明 profile
里有构建项还没决定。显式选一个再重装。`ssh2` 没有这个可选原生模块也能跑，选 `false`
最省事；选 `true` 需要 C++ 工具链。

```yaml
allowBuilds:
  cpu-features: false
  ssh2: false
```

`link:` 或本地 checkout 的开发方式，`git pull` 就是更新；客户端 bundle 会在下次启动时
从磁盘读取。

## 工作原理

```
index.js              host 入口：sshPool 服务、hosts 域、工具路由钩子
client.js             设置页（settings.section slot + Typert 客户端）
cordis.patch.yml      profile bundle 行
src/hosts/            domain.js（schema + 存储）、model.js（合并/脱敏）、
                      config-scan.js（~/.ssh/config 导入）
src/ssh/              pool.js（ssh2 连接池、TOFU、重连）、exec-fs.js
src/tools/            工具注册与 bash/fs/search 实现
src/remote/           Typert 契约 + host 服务（设置页 RPC）
src/workspace/        router.js（占位路径）、placeholder.js
src/jobs.js           远端后台任务
src/policy.js         sandbox 围栏
src/compat/           UI 桥接：右栏 Files / 终端
test/                 387 项测试（node:test）
```

整个项目就是一个小包：host 入口、client bundle、测试和文档都在里面，没有 monorepo 要翻。

主机以记录形式存在 `dsh_ssh_hosts` storage domain（`~/.dsh/storages/dsh_ssh_hosts.json`）。
设置页通过一组 Typert 方法访问宿主（`ssh/listHosts`、`saveHost`、`deleteHost`、
`testConnection`、`scanSshConfig` 以及远端工作区相关调用），不向 wire 暴露 settings
namespace。

## 已知限制

- 在插件的主机端配置里设置 `enableRemoteBash: false`，可关闭模型的远端 Bash 工具。
  手动打开的终端仍可使用。文件工具只检查路径文本，不解析符号链接。
- 覆盖保存会保留文件的普通读写和执行权限。服务器不支持原子替换时，覆盖操作可能报错，
  原文件会保留。文件所有者、ACL 和扩展属性可能变化。
- 修改主机地址、端口或用户名后，需要重新输入原先保存的口令。新操作使用新地址，
  已经启动的任务继续在原主机运行。
- 前台 Bash 保留标准输出和错误输出合计最后 1 MiB。取消或超时会向对应的 SSH 通道
  发送 TERM，远端进程能否停止还取决于服务端对信号的支持。

- 口令**明文**存在 `dsh_ssh_hosts.json`（和上游同样的取舍）；推荐用密钥，私钥本身不会被复制。
- 终端的跳板链走本机 `ssh -J`，跳板机的认证来自系统 ssh 配置/agent；设置页存的口令只用于最终目标。
- `ProxyCommand` 会在本机通过 `/bin/sh` 执行你配置里的命令（和 OpenSSH 同一信任模型）；没配置过的命令不会执行。
- 远端 `grep` 基于 GNU grep，忽略规则和 `rg` 略有差异。
- 不支持 Windows 远端。
- 文件面板顶部的路径仍显示本地占位目录（实际读写用远端路径）；终端依赖本机 `ssh` 客户端。
- 上传写入远端工作区；消息附件卡片仍引用本地暂存副本供模型使用。

## 常见问题

**测试连接失败 / 连不上主机。** 检查 host、port、user；确认远端 `sshd` 在跑、端口可达。
密钥认证要求私钥权限 `600`，路径不要带空格或中文。桌面版从 Finder 启动时可能没有
`SSH_AUTH_SOCK`，插件会回退到 `~/.ssh/id_ed25519` → `id_ecdsa` → `id_rsa`；都没有时
请在主机配置里显式填私钥路径。

**Files 侧栏一直显示 Reading…。** 确认插件已随 profile 加载（重启 DSH）、远端目录存在
且当前用户可读。侧栏每 3 秒轮询一次元数据，网络很慢时首次加载会稍久。

**终端里提示输入密码或确认主机指纹。** 终端就是本机的 `ssh -tt`，按 OpenSSH 的正常流程走；
密钥/agent 认证不会弹密码。终端用系统默认的 `known_hosts`。插件默认也读写这份文件，可以为主机单独指定路径。

**打开大文件会不会整份下载？** 不会。文本预览走远端 `awk` 只取当前页（失败时回退到受
32 MiB 上限约束的整读）。图片和 PDF 的范围请求只读取指定字节，整读和单次分段默认上限均为 32 MiB。

**上传的文件在哪？** 写进远端工作区根目录，重名自动变成 `report (1).pdf`；消息附件卡片
同时保留一份本地暂存副本给模型使用。单次上传上限 256 MiB（当前在内存中缓冲）。

## 开发

```bash
pnpm install
pnpm test          # node --test test/*.test.js
pnpm selfcheck     # 校验 client bundle 与 Typert 描述符
```

客户端 bundle 是手写的（`client.js`），与 `src/remote/contract.js` 里的 Typert 契约
一一对应；两边不一致时 `pnpm selfcheck` 会失败。

## 贡献

点击 **设置 → SSH 连接** 页底的 **问题反馈 ↗**，即可在 GitHub
[新建 Issue](https://github.com/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit/issues/new)
报告问题或提出建议。链接不会自动附带配置或日志。也欢迎提交 PR。

报告问题时请注明 DSH 版本、插件版本和远端系统。Issue 公开可见，请先从文字和截图中移除密码、私钥及内网地址。

## License

MIT，见 [LICENSE](./LICENSE)。原始工作 Copyright (c) 2026 dsh-ssh；
本延续项目 Copyright (c) 2026 Maiwulanjiang Maiming。
