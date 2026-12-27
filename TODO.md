# TODO / Roadmap

当前版本：`1.5.0` · 目标 DSH：0.2、0.3、0.4 · 测试：456 项测试 + CI（Node 22/24）

图例：`P0` 阻塞主流程 · `P1` 重要 · `P2` 体验/工程 · `—` 待定

---

## P0 · Windows 远端支持

Windows 远端支持尚未开始，真机验证需要一台启用 OpenSSH Server 的 Windows 主机。

Windows 不是加一个开关：现有实现默认 POSIX（`cd && cmd`、`grep`/`find`、`/` 路径）。
需要一层平台适配，按以下顺序做，每步都要真机验证：

- [ ] **平台探测**：连接后探测一次（`cmd /c ver`，失败回退 `uname -s`），结果缓存在连接上
- [ ] **路径层**：`C:\x` ↔ `C:/x` 规范化；绝对路径判定、`join`/`relative`；放宽占位目录解码（当前要求以 `/` 开头）
- [ ] **命令层**：按平台生成 cwd 前缀与引号（`cmd /d /c` 或 `powershell -NoProfile -Command`）
- [ ] **bash 工具**：Windows 上明确走 PowerShell，并在工具描述里说明语义差异
- [ ] **搜索工具**：`glob` → `Get-ChildItem -Recurse -File`；`grep` → `Select-String`；输出解析、结果上限、超时
- [ ] **SFTP 文件工具**：`read`/`write`/`edit`/`read_image` 的路径转换
- [ ] **终端**：远端 cwd 命令与默认 shell（cmd / PowerShell）适配
- [ ] **上传**：远端目录路径转换与重名策略
- [ ] **测试**：路径和解析单测，以及 Windows OpenSSH 真机验证
- [ ] **文档**：兼容性矩阵与已知差异（如 `grep` 的 ignore 规则）

**验收标准**：在 Windows 远端上，`bash`/`read`/`write`/`edit`/`read_image`/`glob`/`grep`
七个工具 + Files 侧栏 + Terminal + 上传全部可用，本地工作区无回归。

---

## P1 · 安全与可靠性

- [ ] **口令迁移到 DSH credentials**：不再明文写 `dsh_ssh_hosts.json`；提供旧数据迁移与回滚
- [ ] **ProxyCommand 显式确认**：设置页标注“会在本机执行命令”，首次执行前二次确认
- [ ] **Known hosts 管理**：查看 / 删除 / 重新信任，替代手动删文件
- [ ] **断线状态与重连**：工具错误区分网络/认证/主机密钥（侧栏在线圆点已完成，重连策略仍缺）
- [ ] **连接测试展示完整链路**：`jump1 → jump2 → target`、耗时、认证方式、服务器 banner
- [ ] **多跳凭据**：终端跳板链改为生成临时 `ssh_config`（`ssh -F`），使用插件里存的密钥/端口，而不是依赖系统配置

## P1 · 文件与传输

- [ ] **流式上传**：SFTP write stream + 本地临时文件，去掉 256 MiB 内存缓冲
- [ ] **远端下载**：Files 面板下载文件到本地（保存对话框）
- [ ] **传输进度与取消**：上传/下载进度条，可中止
- [ ] **拖拽上传**：拖文件到 Files 当前目录即上传
- [ ] **批量传输**：目录上传/下载
- [ ] **Files 头部远端路径**：显示 `host:/remote/path`（自绘面板或等上游提供 seam）

## P2 · 体验

- [ ] 导入选择器：勾选要导入的主机、显示 jump 映射、已存在去重
- [ ] 高级字段折叠：`knownHostsPath`、连接超时、keepalive
- [ ] 空状态与错误文案统一（网络/认证/权限/不存在）
- [ ] 中英文案完整性检查（未使用 key 清理、缺 key 告警）

## P2 · 性能

- [ ] Files 轮询自适应：面板可见 3s、隐藏暂停、慢链路退避
- [ ] 目录 stat 缓存与变更合并，减少 round trip
- [x] 连接池容量：满时驱逐空闲连接并带超时（不再无限等待）；跳板连接不被驱逐
- [x] 图片/PDF 范围预览按需读取，单次请求默认上限 32 MiB

## P2 · 工程

- [ ] **E2E**：CI 用 Docker 起 `sshd`（含一个 jump 容器），跑 pool / files / upload / terminal smoke
- [ ] **client bundle 构建去重**：`src/hosts/model.js` 与 `client.js` 内联副本改为构建注入
- [x] 推送版本标签并通过 CI 后，自动发布 GitHub Release 和版本说明，用户按标签安装。
- [ ] **兼容性矩阵**：对 0.2.x 若干版本跑安装 + 启动 smoke
- [ ] **错误码表**：`SshError.stage` → 用户可操作提示（文档 + 设置页内联）

---

## 已完成（近期）

### 1.5.0

- [x] 适配 DSH 0.4 的工作区、文件服务、工具路由和后台任务。
- [x] 减少 SSH 连接、目录查询和文件轮询的重复工作，优化大目录和大文件处理。

### 1.4.14

- [x] 在 SSH 设置页底部增加「问题反馈」，直接打开 GitHub 新建 Issue 页面。

### 1.4.13

- [x] SSH 设置页支持手动检查、查看发布说明以及确认后更新，按完整提交号安装正式版。
- [x] 更新失败时核实已安装版本，按需恢复原版本，提示重启或手动处理。

### 1.4.12

- [x] SFTP 覆盖失败时保留旧文件，保存时保留普通权限，修复分段短读和并发同名上传。
- [x] 修改连接配置时刷新连接池和跳板依赖，合并并发首连，保护正在使用的连接。
- [x] 首次信任绑定实际握手地址、端口和指纹，拒绝撤销密钥，修正通配符和多跳顺序。
- [x] 前后台 Bash 支持 `workdir`，进入目录失败立即停止，支持取消和有上限的前台输出。
- [x] macOS 支持无 SFTP 的读写、目录浏览和无 setsid 的后台任务。
- [x] 加入本机 SSH 握手、OpenSSH SFTP、系统命令和审查回归测试。

### 更早版本

- [x] DSH 0.2 迁移：storage domain、Typert strict codec、primitives 图标
- [x] `~/.ssh/config` 导入（`config.d`、`Include`、`Host *` 默认值）
- [x] Files 侧栏 + Terminal 远端化（SFTP / `ssh -tt`）
- [x] 上传写入远端工作区（重名加序号）
- [x] `ProxyJump` 多跳（引用主机、环检测、终端 `ssh -J`）
- [x] `ProxyCommand`（本机 `/bin/sh` 执行，`%h/%p/%r`）
- [x] 连接测试走跳板/代理链路
- [x] 大文件文本预览按页读取（远端 awk 窗口）
- [x] 目录排序与本地一致
- [x] 桌面端无 `SSH_AUTH_SOCK` 时回退默认私钥
- [x] 搜索框双边框修复
- [x] 侧栏远程工作区：在线/离线圆点、服务器图标、主机 tag（标题改为纯项目名，旧标题自动迁移）
- [x] 远程目录选择器：输入筛选、固定宽度、只纵向滚动
- [x] 设置页版本页脚 + GitHub tag 更新检查（6h 缓存，失败静默）
- [x] 桌面端本地目录弹窗改走 Electron IPC（不再经 host 的 osascript）
- [x] 清空跳板机 / ProxyCommand 可保存；测试连接走完整跳板链路
- [x] 全量复查修复：客户端弹窗竞态/焦点/换主机残留状态；池容量挂死；ExecFs 空文件写入；
      job 日志增量读取；Files 监听器泄漏；占位目录清理尊重 DSH_SSH_REMOTE_ROOT 并预加载；
      stderr 上限；已知主机字段控制字符校验

## 已知限制

- 口令明文存储（见 P1 迁移项）
- 终端跳板认证依赖系统 ssh 配置/agent
- 不支持 Windows 远端（见 P0）
- Files 顶部仍显示本地占位路径
- 不支持 `Match` 块的完整语义（导入时跳过）
- 两个 DSH 实例共享同一 `DSH_HOME` 时 storage 可能互相覆盖
