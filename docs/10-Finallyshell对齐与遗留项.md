# 10 · Finallyshell 对齐与遗留项处理（v0.1.10）

> 交付范围：把「添加主机」重做成与 Finallyshell 一致的**四 Tab 连接编辑器**，并补齐它背后的代理 / 跳板机 / 隧道 / 监控 / 私钥 / 编码能力；同时逐项处理上一轮遗留清单。
> 环境：NAS `192.168.1.100`（fnOS，admin/REDACTED），fpk 版本 `0.1.10`，`platform=all`，零原生模块。

---

## 一、结论摘要

| 项目 | 状态 |
|---|---|
| 四 Tab 连接编辑器（SSH 连接 / 终端 / 代理 / 隧道） | ✅ 已实现，交互与文案对齐 Finallyshell |
| 终端选项（终端类型 / 编码 / 退格键 / 删除键） | ✅ 已生效（实测 GBK 通道起作用） |
| 私钥认证 | ✅ 端到端通过 |
| 代理：SOCKS5 / 跳板机 | ✅ 端到端通过；HTTP CONNECT 单测通过（无真实代理服务） |
| 隧道 -L / -R / -D | ✅ 三条都通过，curl 实测 200 |
| 服务器监控面板 | ✅ 已实现（原计划 M3-01，提前落地） |
| 删除连接入口 | ✅ 新增（原先缺失，接口有但无 UI） |
| 本轮修复的真实缺陷 | 4 个（见 §四） |
| 遗留项 L1/L2/L3/L5/L6 | 仍有阻塞或待确认（见 §六） |

---

## 二、交互与字段：与 Finallyshell 的逐项对照

### 2.1 入口

| 场景 | 行为 |
|---|---|
| 左下「＋ 添加主机」 | 打开「新建连接」弹窗（不再是左下内联表单） |
| 主机项 hover / 选中 | 右侧出现 ✎，点击打开「编辑连接」弹窗 |
| 弹窗内「删除连接」 | 仅编辑态出现，点击弹确认框 |

### 2.2 SSH 连接

| 分组 | 字段 | 说明 |
|---|---|---|
| 常规 | 名称 / 主机 / 端口 / 备注 | 名称留空时自动用 `user@host` |
| 认证 | 认证方法（密码 / 私钥）、用户名 | 切换方法时下方字段联动显隐 |
| | 密码 | 仅密码方式 |
| | 私钥 / 私钥密码 | 仅私钥方式，支持粘贴 PEM 全文 |
| | 记住密码 | 关闭时凭据只留在进程内存，不落盘 |
| 高级 | 启用 exec 通道（服务器监控） | 关闭后不采集监控；提示文案与 Finallyshell 一致：*有些跳板机在打开额外通道时会断开连接，这时请关闭此项。* |

### 2.3 终端

| 字段 | 可选值 |
|---|---|
| 终端类型 | `xterm-256color`（默认）/ xterm / xterm-color / vt100 / vt220 / linux / screen-256color / tmux-256color / ansi |
| 字符编码 | 默认 UTF-8 / GBK / GB18030 / Big5 / Shift_JIS / EUC-KR |
| 退格键发送 | 默认 ASCII 删除（^?）/ 控制字符 H（^H） |
| 删除键发送 | 默认 VT220（ESC [3~）/ ASCII 删除（^?）/ 控制字符 H（^H） |

底部保留 Finallyshell 的提示：*修改在下次连接时生效。*

### 2.4 代理

类型四选一：**不使用 / SOCKS5 / HTTP / 跳板机**。

- SOCKS5、HTTP：地址 / 端口 / 用户名 / 密码（选类型时端口自动填 1080 / 8080）
- 跳板机：从已保存连接里选一台，相当于 `ssh -J`
- 提示随类型切换：
  - 不使用 → *直接连接主机。*
  - SOCKS5 → *由代理解析主机名，所以可以填只有代理所在网络才认识的名字。*
  - HTTP → *使用 HTTP CONNECT，代理需要允许连接主机的 SSH 端口。*

### 2.5 隧道

- 表格列：类型 / 监听 / 转发到 / 启用
- 说明：*经过这个主机的连接转发的端口。已启用的隧道会在会话连接时启动，断开时停止。*
- 按钮：添加… / 编辑… / 移除；空态：*还没有隧道。添加一个来转发端口。*
- 子对话框：类型（本地 -L / 远程 -R / 动态 -D）、监听地址、监听端口、目标主机、目标端口、启用；选「动态」时隐藏目标字段

### 2.6 操作反馈

错误提示出现在底部按钮左侧，文案与 Finallyshell 逐字一致：

```
请填写主机 / 请填写用户名 / 端口应为 1 到 65535 / 请选择私钥文件
只能包含字母、数字和 - . + _ / 请选择跳板机 / 请填写目标主机
已有另一条隧道监听这个端口
```

保存成功后：新建的会立刻连接；编辑的不打断当前会话。

---

## 三、实现位置

| 文件 | 内容 |
|---|---|
| `sshapp-src/frontend/index.html` | `#host-modal` 四 Tab 结构、`#tunnel-modal`、`#confirm-modal` |
| `sshapp-src/frontend/app.js` | `openEditor/closeEditor/fillForm/collectForm`、`setPage/syncAuth/syncProxy`、隧道增删改、`mapKeys`、`renderMonitor`、删除确认 |
| `sshapp-src/frontend/app.css` | `.editor-nav/.editor-pages`、`.form-row`、`.tunnel-table`、`.m-metrics/.bar`、`.host-edit` |
| `sshapp-src/backend/lib/hostmodel.js` | 归一化、校验、`publicHost`、`effectiveTerminal` |
| `sshapp-src/backend/lib/netproxy.js` | SOCKS5 / HTTP CONNECT / 跳板机出站 |
| `sshapp-src/backend/lib/tunnels.js` | `-L` / `-R` / `-D` |
| `sshapp-src/backend/lib/monitor.js` | 单次 exec 采集（`@@SEP@@` 切段） |
| `sshapp-src/backend/server.js` | `POST/PUT/DELETE /api/hosts`、`resolveTransport`、`doOpen`、`startMonitor` |

---

## 四、本轮修掉的 4 个真实缺陷

### 缺陷 1：`tunnels` 帧早于 `ready` 发出，前端直接丢弃

`doOpen` 里隧道启动后立刻 `send('tunnels')`，但 `ready` 在最后才发。前端 `handle('tunnels')` 用 `d.sessionId === state.sessionId` 判断，此时 `state.sessionId` 还是 `null`，帧被丢弃 —— 隧道明明起来了，界面上却什么都没有。

**修复**：把通知挪到 `ready` 之后（`startedTunnels` 暂存，`send('ready')` 后再发）。
**验证**：监控条标签显示「隧道 3」，tooltip 列出三条描述，终端打印「已启动 3 条」。

### 缺陷 2：代理握手丢包导致卡死

原 `readExact()` 每次读都重新挂 `data` 监听，读够了就把余量 `sock.unshift(rest)` 还回去。socket 处于 flowing 模式时，`unshift` 会**立刻**把余量 emit 出去，而新监听还没挂上 —— 数据静默丢失。代理把「请求应答 + 绑定地址」合成一个包时必然踩到，表现为一直卡在「正在连接…」。

实测确认 Node 22 上 `pause() + unshift()` 也不会补发（单独验证过：`later got: ""`）。

**修复**：
- 握手期改用带缓冲的 `makeReader()`，全程只挂一次监听，余量留在内部缓冲区
- 握手结束用 `Duplex` 包一层把余量推到流首，而不是 unshift
- 顺带修掉域名型绑定地址少读一个长度字节的越界

**验证**：新增 `sshapp-src/scripts/test-proxy.mjs`，模拟「问候分片 + 应答粘包」「CONNECT 头与数据粘包」「407」「连接被拒」四个场景，4/4 通过。

### 缺陷 3：`hasKey` 从未持久化，私钥主机被误判为「没有私钥」

`publicHost()` 读 `rec.hasKey`，但 `hasKey` 只在 `credentialsFor()` 的返回值里出现，从没写进 `hosts.json`。后果：编辑一台私钥认证的主机、不重新粘贴私钥，前端校验直接拦下「请选择私钥文件」；主机列表的「· 私钥」后缀也永远不显示。

**修复**：新增 `publicHostOf(ctx, rec)`，从密钥库实时算 `hasKey/hasPassword`；`listHosts`、`POST`、`PUT` 的响应统一走它。同时给 `normalizeHostInput` 加 `hasExistingKey` 选项，编辑时允许沿用已保存的私钥。

### 缺陷 4：跳板机转发被拒时提示不可操作

fnOS 默认 `AllowTcpForwarding no`，`ssh2` 只回 `Channel open failure: open failed`，原文对用户毫无意义。

**修复**：把 `channel open failure / open failed / administratively` 一并识别为转发被拒，文案改成
*「跳板机 192.168.1.100 拒绝转发到 127.0.0.1:22，通常是它的 sshd 设置了 AllowTcpForwarding no」*。

---

## 五、验证证据

### 5.1 四 Tab 编辑器

截图见 `shots/05-editor-ssh.png` ~ `shots/09-tunnel-dialog.png`：四个 Tab 可切换、字段联动、隧道表格空态、隧道子对话框均正常。DOM 断言：`tabs = ["SSH 连接","终端","代理","隧道"]`，`delVisible = true`。

### 5.2 终端

```
root@FnOS:~# echo REGRESSION-OK-2
REGRESSION-OK-2
```

### 5.3 监控条（真实数据）

```
192.168.1.100  已连接  主机 FnOS  用户 root  系统 Debian GNU/Linux 12 (bookworm)
运行 1天16小时  CPU 1%  内存 4.0G/7.8G  磁盘 17.9G/54.6G  负载 0.40 0.28 0.17
```

采集方式与 Finallyshell 一致：单次 exec 往返 + `@@SEP@@` 分隔符，5 秒轮询，失败静默不打断终端。

### 5.4 私钥认证

生成 ed25519 密钥 → 写入 NAS `authorized_keys` → 建主机（auth=key，termType=vt100）→ 连接成功，`hasKey=true`，拿到 `root@FnOS:~#`。测试完成后已把该公钥从 `authorized_keys` 移除、私钥删除。

### 5.5 代理与跳板机

| 链路 | 结果 |
|---|---|
| 跳板机：经 `192.168.1.100:2222` 转发到 `127.0.0.1:22` | ✅ 已连接 |
| SOCKS5：经 `127.0.0.1:11080` 连 `192.168.1.100:2222` | ✅ 已连接 |
| HTTP CONNECT | ⚠️ 仅单测（环境缺 HTTP 代理服务） |

> 测试用的 `:2222` 是临时启动的 `sshd -o AllowTcpForwarding=yes`，因为 **fnOS 自带 `/etc/ssh/sshd_config.d/trim_sshd.conf` 里写着 `AllowTcpForwarding no`**。测试结束已停掉该进程。
> 这一点对产品有直接影响：**如果目标机就是 fnOS 本身，隧道和跳板机都会被它自己的 sshd 拒绝**，界面上会看到上面那条提示。

### 5.6 隧道

| 类型 | 配置 | 实测 |
|---|---|---|
| `-L` 本地 | `127.0.0.1:18081 → 127.0.0.1:5666` | `curl` 返回 **200** |
| `-R` 远程 | `127.0.0.1:18082 → 127.0.0.1:5666` | `curl` 返回 **200** |
| `-D` 动态 | `127.0.0.1:11080`（SOCKS5） | `curl --socks5` 返回 **200** |

### 5.7 编码选项

同一台 UTF-8 服务器，把编码设成 GBK 后 `echo 中文测试` 输出变为乱码（`中文测�`）—— 说明 encode/decode 双向通道确实在工作。乱码本身是**正确行为**：服务器是 UTF-8，客户端按 GBK 解必然错。真正的 GBK 端到端需要一台 GBK locale 的主机，当前环境没有。

### 5.8 删除连接

编辑态出现「删除连接」→ 确认框标题 `删除"编码测试"？`、正文说明不可恢复且主机密钥按地址保留 → 确认后主机消失、编辑器关闭、状态栏「已删除连接」。

---

## 六、遗留清单：逐项完成情况与待确认

| 编号 | 项目 | 状态 | 待确认 |
|---|---|---|---|
| L1 | fpk 签名 | ❌ 仍阻塞 | `fnpack` 只有 `cert status/import`，无生成能力，必须官方签发 `developer.key` + `developer.crt`。**是否已在走申请流程？** 当前只能 `--nosign`，安装时用户需接受一次签名风险提示 |
| L2 | 正式升级通道 | ⚠️ 部分 | `appcenter-cli` 无 upgrade，`install-fpk` 对已安装应用是幂等 no-op（改 manifest version 也不生效）。唯一路径是 uninstall + install，而卸载会清空 `/vol1/@appdata/sshapp`，已用持久目录 `sshapp-backup` 备份绕过。**生产是否接受"停机 + 备份恢复"？还是要做应用内自更新？** |
| L3 | HTTPS 证书 | ⚠️ 未实施 | 当前 5667 是自签，浏览器告警。**是否统一由 fnOS 网关证书兜底？** 若走网关就不需要应用自己管证书 |
| L4 | 监控面板 | ✅ **本轮已闭环** | 原计划 M3-01，已提前实现。仅需确认：`noMonitor` 默认值是否应保持「开启」 |
| L5 | 文件面板 | ✅ 已实施（2026-12-03） | 双栏 + 上传下载 + 进度；剩远程编辑器（M4-05） |
| L6 | 多用户隔离实测 | ❌ 未实施 | 归 M2-06。**需要一个非 admin 的 fnOS 账号做实测** |
| L7 | HTTP CONNECT 端到端 | ⚠️ 仅单测 | 环境没有现成 HTTP 代理。**是否需要在 NAS 上起一个 tinyproxy 做一次实测？** |
| L8 | GBK 端到端 | ⚠️ 仅通道验证 | 需要一台 GBK/GB18030 locale 的主机才能验证真实中文显示 |
| L9 | 分组 / 文件夹 | ❌ 未实现 | Finallyshell 有 Folder 树（新建文件夹、移动到文件夹、折叠）。本轮四个 Tab 截图里没有它，属于列表组织能力，未纳入 |
| L10 | 右键上下文菜单 | ❌ 未实现 | Finallyshell 用右键菜单做「编辑 / 复制 / 删除 / 在此打开」。当前用 hover ✎ + 弹窗内删除替代 |
| L11 | 隧道运行态面板 | ❌ 未实现 | 右下「隧道」页签仍禁用；当前只在监控条标签上显示条数与 tooltip |

---

## 七、部署与回归

```bash
bash scripts/build-fpk.sh      # 1.9M，零 .node
bash scripts/deploy-fpk.sh     # 备份 → 卸载 → 安装 → 恢复 → 启动
```

- 版本：`0.1.10`，`appcenter-cli list` 显示 `running`
- 用户数据 5 个文件在升级后完整恢复
- 回归：`echo REGRESSION-OK-2` 正常回显，监控条有数据，三条隧道全部起来

### 测试脚本（可重复执行）

| 脚本 | 用途 |
|---|---|
| `sshapp-src/scripts/test-proxy.mjs` | 代理握手单测（分片 / 粘包 / 407 / 拒绝），`npm test` |
| `scripts/gen-batch-*.mjs` | 生成 `agent-browser batch` 的 stdin JSON，覆盖编辑器 / 私钥 / 跳板 / 隧道 / 编码 / 删除 |

### 环境清理

- 临时 `sshd :2222` 已停止
- 测试公钥已从 `/root/.ssh/authorized_keys` 移除，私钥文件已删
- 测试主机（转发主机 / 跳板测试 / 隧道测试 / SOCKS5代理测试 / 密钥测试 / 编码测试）已删除
- 误删的原有主机「测试弹窗」已按原参数恢复

---

## 八、视觉与交互对齐 FinalShell（0.1.17，2026-12-04）

前七节解决的是「有没有这个功能」，这一节解决的是「看起来是不是同一个软件」。约束只有一条：**只改视觉与交互反馈，不动任何业务逻辑**——所有元素 id、接口、状态机、快捷键语义保持原样，所以 797 项后端断言、270 项 UI 断言不需要为新皮肤改一行。

### 8.1 布局：从「四象限」改成 FinalShell 的两列

```
┌──────────────┬────────────────────────────────────┐
│ 主机信息      │ 终端（纯黑）                        │
│ IP / 复制     │                                    │
│ 系统|连接页签  │                                    │
│ 负载/CPU/内存 │                                    │
│ 磁盘进度条    │                                    │
├──────────────┤                                    │
│ 主机 | 会话   ├────────────────────────────────────┤
│ 会话列表      │ > 命令输入栏                        │
│ （选中=蓝底） ├────────────────────────────────────┤
│              │ 文件 传输 隧道 审计 命令            │
│ ＋添加主机    │ 路径栏 + 图标工具条                 │
│              │ 目录树 │ 文件表                     │
└──────────────┴────────────────────────────────────┘
```

改动只在 grid 模板与一个 `flex-direction`：`monitor` 从横跨整行的状态带变成左栏顶部的信息面板，`sessions` 落在它下面，终端与文件面板占据右列。这样左栏宽度（292px）与 FinalShell 的 285px 基本一致，文件表的可用宽度也随之对齐。

### 8.2 设计令牌

| 令牌 | 值 | 用途 |
|---|---|---|
| `--bg` | `#eef0f3` | 窗体底色（面板之间的 1px 缝隙） |
| `--surface` / `--surface-2` / `--surface-3` | `#fff` / `#f4f5f7` / `#eceef1` | 内容区 / 工具条 / 页签底 |
| `--border` / `--border-strong` | `#d5d9de` / `#c3c9d1` | 分隔线 / 控件描边 |
| `--text` / `--text-dim` | `#1d1d1f` / `#6b7076` | 正文 / 次要信息 |
| `--accent` / `--sel` | `#1677ff` / `#d6e7ff` | 选中、主按钮 / 表格选中行 |
| `--radius` | `3px` | 按钮、输入框、弹窗；页签 3px 上圆角 |
| 字号 | 12px 正文，11px 辅助，10.5px 状态栏 | 比上一版整体小 1px，信息密度对齐 FinalShell |
| 字体 | 微软雅黑 / 苹方 / Segoe UI；等宽 Consolas | 终端与路径用等宽，其余用界面字体 |

行高统一到 22–24px：文件表 23px、目录树 22px、会话项 36px（两行）、面板页签 23px。

### 8.3 组件对照

| FinalShell 元素 | 本次实现 | 说明 |
|---|---|---|
| 左上 IP + 复制 | `#m-ip::before` 加 `IP` 前缀 + `复制` 链接 | 复制走 `navigator.clipboard`，http 环境自动退回 `execCommand`，按钮文字闪一下「已复制」 |
| 系统信息 / 运行 页签 | `.m-tab` 两个真页签（系统信息 / 连接信息） | 切换用 `hidden` + class，不重建 DOM；两页等高，切页不抖动 |
| 负载 / CPU / 内存 / 交换 进度条 | 负载文本 + CPU/内存/磁盘三条进度条 | 顺序对齐；内存橙、磁盘蓝；`data-pct` 让「41% 3.2G/7.8G」由 CSS 拼出来，不额外存状态 |
| 会话列表选中项 | 蓝底白字、主机名加粗、地址淡一档 | 与 FinalShell 的会话条目一致；编辑铅笔在选中时转白 |
| 底部文件面板页签 | 文件 / 传输 / 隧道 / 审计 / 命令，各带彩色小图标 | 采用「文件夹式」页签：灰底未选中、白底选中、下沿与内容区同色，不留断线 |
| 路径栏 + 图标工具条 | 面包屑装进 24px 描边输入框，右侧图标组（上传/新建/下载/编辑/重命名/权限/删除） | 文字按钮改图标 + `title`，一行放得下；id 全部保留 |
| 文件名/大小/类型…表头 | 灰底加粗、列间 1px 分隔、排序箭头改 ▴▾ | 与 FinalShell 的文件表同构（列序沿用原实现） |
| 目录树 | 行高 22px、文件夹图标、选中浅蓝 | 折叠箭头保留 ▸/▾ |
| 命令输入栏 | `>` 提示符 + `~/` 目录标签 + 描边输入框 + 图标按钮 | 原来提示符是 `$`，改成 FinalShell 的 `>`（仅改字符，语义不变） |
| 弹窗 | 直角卡片（3px）、1px 深色描边、灰底标题栏、右下按钮组 | 覆盖主机密钥、连接编辑、新建文件、隧道、确认框、快捷命令 |
| 表单 | 输入/下拉 26px 高、聚焦蓝色描边 + 2px 光晕 | 修掉了「全局 24px 高 + 8px 内边距」把文字裁掉的问题；多选列表框单独放开高度 |

### 8.4 图标

- 全部改为 CSS `mask` + `background-color: currentColor` 的单色图标：按钮 hover 变蓝时图标跟着变，不需要第二套图片。
- 文件图标按扩展名分色：目录金黄、代码/配置蓝、脚本绿、压缩包紫、图片/视频青。判断只读文件名，不碰类型逻辑（`icon.dataset.ext`）。
- 面板页签图标保留各自颜色（文件夹金、传输蓝、隧道青、审计灰、命令蓝），选中时只做饱和度微调。

### 8.5 交互反馈

| 状态 | 表现 |
|---|---|
| hover | 按钮浅蓝底 + 蓝描边；表格/树/会话行浅蓝底；页签变浅蓝 |
| active | 按钮底色再深一档（模拟按下）；页签与列表项切换即时 |
| disabled | 透明度 0.4–0.5，光标 default；文件工具条的下载/编辑/重命名/权限/删除在没有选中项时全灰 |
| focus | 键盘聚焦 1px 蓝框；输入框聚焦是描边 + 2px 光晕，与 FinalShell 的聚焦态一致 |
| 选中 | 文件表浅蓝整行（含列分隔线同步变色）；目录树浅蓝；会话项蓝底白字 |
| 空状态 | 统一 12px 灰字 + 1.7 行高；连接未建立时左侧显示「连接后显示 CPU / 内存 / 磁盘」虚线框 |
| 错误 | 危险色统一 `#d93a3a`，隧道错误行、审计退出码、表单错误沿用同一色值 |

### 8.6 刻意不做的部分

| 项 | 原因 |
|---|---|
| 进程表（内存/CPU/命令三列） | 需要远端 `ps` 采样通道。当前监控只走 exec 的只读采集，另开一条采样会改连接模型，超出「只改视觉」的边界 |
| 实时流量曲线（ens192 / 延迟） | 同上，且 1s 级采样对 NAS 是持续负担 |
| 文件表多选列 / 右键菜单 | 现有交互是单选 + 工具条，多选要改选择模型（业务逻辑），不在本轮 |
| 交换分区 | 采集端没有 swap 字段，不做假数据 |
| 窗口标题栏 / 最小化按钮 | 这是浏览器里的页面，不是桌面窗口；伪造标题栏会挡住真实拖拽区域 |

### 8.7 回归

| 套件 | 结果 |
|---|---|
| `npm test` | 13 组全部通过（内核 162、接口 81、shellkit 162 等，与 0.1.16 同口径） |
| `npm run verify:ui` | 文件 15 / 编辑器 64 / 传输 35 / 隧道 28 / 审计 30 / 命令 68 / 移动 30 |
| 真机 | 沿用 0.1.16 的 118 项（本轮只改前端样式，未改接口） |

改动文件：`frontend/app.css`（令牌 + 主题层 + 组件重绘）、`frontend/index.html`（左栏结构、页签与工具条图标、资源版本）、`frontend/app.js`（终端配色、指标百分比、页签/复制、编辑图标）、`frontend/files.js`（扩展名标记）、`frontend/cmdinput.js`（提示符字符）。

---

## 九、可拖拽分栏（0.1.18，2026-12-04）

上一节把界面做成了 FinalShell 的样子，但尺寸是固定的：左栏写死 292px、文件面板写死 268px。远程运维的实际用法里，这两种尺寸经常都不对——看日志时要宽终端，改配置时要高文件面板。这一节让四条边界都能拖。

### 9.1 改了哪四条边界

| 分隔条 | 拖动改变 | 原来 |
|---|---|---|
| `#split-col` | 左栏宽度（信息面板 + 会话列表） | 写死 292px（≤1279 为 244px） |
| `#split-monitor` | 左栏内「信息面板 / 会话列表」的高度 | 信息面板 `auto`，会话吃剩余 |
| `#split-panel` | 右侧「终端 / 文件面板」的高度 | 写死 268px（≤1279 为 214px） |
| `#split-tree` | 文件面板内「目录树 / 文件表」的宽度 | 写死 184px（≤1279 为 150px） |

实现上只多了一个变量层：

```css
.app {
  --col-left: 292px; --row-monitor: auto; --row-panel: 268px;
  grid-template-columns: var(--col-left) 1fr;
  grid-template-rows: var(--row-monitor) 1fr var(--row-panel);
}
```

`layout.js` 只写这三个变量和 `.tree` 的 `width`，**没有任何业务状态被改动**：元素 id、接口、快捷键、状态机、`files-open` class 全保持原样，所以 271 项既有 UI 断言一行没改就全过了。

### 9.2 尺寸限制

限制分两种：拖动时夹住「这次能到哪儿」，窗口缩放时夹住「这次能显示多大」。

| 块 | 下限 | 上限 | 为什么 |
|---|---:|---:|---|
| 左栏 | 200 | 640，且右列 ≥ 320 | 右列再窄，终端就只剩几列字符 |
| 信息面板 | 88 | 520，且会话 ≥ 132、终端 ≥ 132 | 88px 正好是标题 + 两个页签 |
| 文件面板 | 108 | 700，且终端 ≥ 132 | 108px 是页签 + 一行工具条 |
| 目录树 | 110 | 420，且文件表 ≥ 240 | 文件表比树更需要宽度 |

上限还会和兄弟块联动取更紧的那个：例如信息面板已经 283px 高时，文件面板的上限自动降到 `900 − 283 − 132 = 485`。这样"拖任意一条都不会把别的块挤没"是算出来的，不是靠试出来的。

### 9.3 拖动时的行为

| 细节 | 做法 | 原因 |
|---|---|---|
| 实时改布局 | 每次 pointermove 直接写 CSS 变量 | 画预览线只能看位置，看不出内容会不会挤爆；文件表列宽、面包屑省略都得真实反映 |
| 终端重排 | 拖动中按 70ms 节流调 `SshBridge.refit()`，松手再补一次 | 不重排就会出现"黑色区域比 xterm 大"的空白；每帧都 fit 又太贵（要量字符宽） |
| 命中区 | 7px 宽，压在 1px 缝隙正中 | 1px 的线鼠标根本点不到；加宽又会在视觉上切一道沟 |
| 视觉反馈 | 平时完全透明，hover / 聚焦 / 拖动时才浮出 3px 蓝线 | 不拖的时候界面要和上一版一模一样 |
| 光标锁定 | 拖动时 `body.is-resizing-x/y` 把所有子元素光标锁成 `col-resize` / `row-resize`，并禁用选中 | 鼠标掠过终端时会被 xterm 的 canvas 抢走指针，顺便还会选中文字 |
| 指针捕获 | `setPointerCapture` + window 上的 move/up | 拖出窗口再松手也能正确结束；`pointercancel` 一起收 |
| 双击 | 复位该条边界（回到 CSS/断点默认值） | 拖坏了不用去清 localStorage |
| 键盘 | 聚焦后 ←→ / ↑↓ 微调 8px（Shift = 32px），Home 复位 | 精确置位，也让分隔条可被键盘用户使用 |
| 持久化 | `localStorage['sshapp.layout.v1']`，只存拖过的项 | 刷新后保持；复位过的 key 会被删掉，不会"复了位但下次又回来" |

**软夹取**：窗口变窄时，存储值不动，只夹当次显示的值。900px 下把 500px 的左栏夹到 460 显示，拉回 1440px 又回到 500 —— 不会因为一次缩窗把用户的布局永久改写。

### 9.4 与"展开文件面板"的关系

原来展开是改 grid 模板（`.app.files-open { grid-template-rows: auto 1fr min(48vh,460px) }`），这跟手动拖动会互相打架：拖完再点展开，拖的高度被冲掉；展开后拖动，再点收起又回不去。

改成统一由 `--row-panel` 管：`setExpanded()` 只在状态真的变化时调 `Layout.expandPanel(on)`，展开时记住当前高度、收到 `min(48vh, 460)`；收起时恢复记住的值。`.files-open` class 保留（测试与状态判断还在用），但不再参与布局。

### 9.5 刻意不做

| 项 | 原因 |
|---|---|
| 移动端拖拽 | 手机是抽屉 + 底部面板，没有"相邻区域"可挤压；分隔条在这里直接 `display:none` |
| 记住每个主机的布局 | 现在的诉求是"窗口大小不合适"，与主机无关；按主机存会让切主机会跳一下 |
| 拖动时显示尺寸数值 | 终端行列数已经在 resize 后同步给 PTY，再弹一个 px 提示只是噪音 |
| 面板互换/停靠 | 那是布局系统（要重排 DOM），不是"拖边界" |

### 9.6 回归

| 套件 | 结果 |
|---|---|
| `npm test` | 797 项全通过（本轮只改前端，接口零改动） |
| `npm run verify:ui` | **299 项**：文件 15 / 编辑器 64 / 传输 35 / 隧道 28 / 审计 30 / 命令 68 / 移动 31 / **布局 28** |
| 新增 `shot-layout.mjs` | 28 项：命中区位置、三条边界拖动后的联动位移、四条下限/上限夹取、双击复位、方向键微调、localStorage 落盘、900/780/1440 三档缩放的夹取与恢复、终端行数随面板变化、悬停高亮 |

改动文件：`frontend/layout.js`（新增）、`frontend/app.css`（变量化 grid + 分隔条样式）、`frontend/index.html`（分隔条 DOM + 脚本引入 + 资源版本）、`frontend/files.js`（展开交给 `Layout.expandPanel`）、`frontend/app.js`（暴露 `SshBridge.size()` 供断言终端行列）、`scripts/shot-layout.mjs`（新增）。

## 十、上传：两种来源，一个目标（0.1.19，2026-12-04）

上一版的上传是一个 `<label>` 套隐藏 `<input type="file">`：只能选**本机**文件，
图标和旁边一排按钮同色（看起来像禁用），而且"传到哪"只有一句 title 提示。
三件事都得改。

### 10.1 两种来源

| 来源 | 走哪条路 | 字节路径 |
|---|---|---|
| 本机文件 | `POST /api/sftp/upload`（XHR raw body） | 电脑 → NAS → 目标机，全程流式、不落盘 |
| NAS 上的文件 | `POST /api/sftp/copy`（NDJSON 进度） | 目标机内部读一条流、写一条流，**不经过浏览器** |

第二种是这次新加的。真实诉求是"安装包在 `/vol1/downloads`，我要把它放到当前目录"：
先下载再上传会把同一份字节在 NAS↔电脑之间搬两遍，20GB 的目录等于不可用。
后端 `SftpService.copyRemote()` 在同一台机器上开两条 SFTP 流对着拷，浏览器只收进度事件。

**NAS 页签从哪开始**（0.1.20）：固定 `/vol1/1000`。NAS 上用户真正放数据的地方是
`/vol1/1000`，家目录 `/home/xxx` 只是个壳子，落在那儿等于每次都要往上翻两层。
这个默认值**每次打开都生效**，不记"上次浏览到哪"——记了之后同一句"默认 /vol1/1000"
在某些时候不成立，比多点两下更难解释。换到别的 Linux 主机（没有 `/vol1/1000`）时
`listDir` 回落一次 home，不会一打开就是"打不开这个目录"。

### 10.2 目标永远是当前文件夹

| 之前 | 现在 |
|---|---|
| 只有一句 title「上传文件…」 | 弹窗标题直接写「上传到 /home/root」，副标题写明"选中某一行不会改变目标" |
| 选中项与上传目标的关系没有明说 | 目标在打开弹窗那一刻**锁定**，之后点复选框、翻 NAS 目录都不影响 |

没有做"上传到选中目录"：那是最容易传错地方的一种隐式跳转（用户只是想选中一行看详情，
结果文件进了那个子目录）。要换目录就先在文件面板里进去，语义只有一个。

### 10.3 按钮不再默认发灰

上传是文件面板最常用的动作，所以做成蓝色主按钮（`--accent-weak` 底 + 蓝图标），
和旁边 8 个灰色图标区分开。只有真的不可用（没会话 / 没打开目录）才 `disabled`。

弹窗里的「开始上传」也是蓝色主按钮，**永远可点**：没选文件时点它得到一句
「先选文件：点「选择文件…」，或者把文件拖进来。」，而不是一个灰掉、也不解释原因的按钮。

### 10.4 进度、覆盖与清理

| 场景 | 行为 |
|---|---|
| 进度 | 先发 `plan`（总字节数，由一次预遍历算出），再按 ≥64KB / ≥120ms 发 `progress`，最后 `done` |
| 同名 | 服务端回 409 `SFTP_EXISTS`，前端弹确认框问"要覆盖吗"，覆盖才带 `overwrite:true` 重发 |
| 取消 | 关弹窗/取消任务 → fetch abort → 服务端 `res.on('close')` 中止两条流 |
| 中途失败 | 删掉已经写出去的顶层那一份（半成品比明确失败危险得多） |
| 符号链接 | 按目标内容复制；断链跳过并在 `plan.skipped` 里计数 |
| 权限 | 沿用源文件的 mode（目录 755、文件 644/600 等），不按 umask 重算 |

NDJSON 而不是轮询：一次复制可能有几万个进度点，额外开一个任务表 + 轮询接口只会多一份
需要清理的状态；把事件写在响应体里，连接断了清理就是自然的。

### 10.5 刻意不做

| 项 | 原因 |
|---|---|
| 记住"上次上传到哪个目录" | 目标就是当前文件夹，记别的目录反而会和界面显示的不一致 |
| 拖拽整个文件夹上传 | 需要递归建目录 + 逐个文件排队，和"复制目录"的能力重叠；本机目录拖进来目前只取文件 |
| 上传前预检同名（一次 stat） | 多一次往返只为了提前 200ms 报错，还可能和真正写入时的状态不一致 |
| 断点续传 | SFTP 的 `WRITE` 带 offset 可以做，但要记录每个文件的进度并处理源文件变化，不是这一轮的范围 |

### 10.6 回归

| 套件 | 结果 |
|---|---|
| `npm test` | **815 项**（新增 18 项：文件复制、目录递归、总字节数、409 覆盖、自身子目录、目标非目录、源/目标不存在、审计） |
| `npm run verify:ui` | **318 项**：**文件 29** / 编辑器 64 / 传输 35 / 隧道 28 / 审计 30 / 命令 68 / **移动 36** / 布局 28 |
| 新增 UI 断言 | 目标=当前文件夹（选中目录也不改）、上传按钮有底色不是灰图标、开始上传是蓝色主按钮、空选时给提示且不关窗、本机选中先列出来、NAS 页签默认停在 /vol1/1000（不是家目录）、关掉重开仍从同一处开始、勾选后汇总写明"不经过本机"、NAS 内复制完成后远端内容一致；移动端弹窗不溢出、开始上传在可视口内、列表行高 ≥30px |

改动文件：`frontend/upload.js`（新增）、`frontend/index.html`（工具栏按钮 + 上传弹窗 + 脚本引入）、
`frontend/app.css`（`.upload-btn` / 弹窗 / 移动端）、`frontend/files.js`（`uploadFiles(files, dir)`、
`copyRemote`、`copy` 队列 runner、暴露 `current()` / `listRemote()`）、`frontend/transfers.js`（三种任务的图标与文案）、
`backend/lib/sftp.js`（`copyRemote` / `_planCopy` / `_copyFile`）、`backend/server.js`（`POST /api/sftp/copy` NDJSON + health 版本号读 package.json）、
`scripts/test-sftp.mjs`、`scripts/shot-files.mjs`、`scripts/shot-transfers.mjs`。

## 十一、下载分两条路 + 三处界面修正（0.1.21，2026-12-04）

### 11.1 三处界面修正

| 现象 | 真正的原因 | 修法 |
|---|---|---|
| 传输页顶部「继续排队 / 并发 2」被压成一条 4px 的缝 | **类名撞车**：任务行的进度条也叫 `.tx-bar`，`height: 4px; overflow: hidden` 把工具条一起压扁了 | 进度条改名 `.tx-meter`（DOM + 5 条 CSS 选择器），工具条恢复 22px 高 |
| 手机顶部一条白带 | `.monitor` 既给了 40px 的 `min-height`，又无条件补 `env(safe-area-inset-top)`；浏览器/WebView 已经替内容让过状态栏，再补就是白带 | 顶栏压到 **30px** 单行；safe-area 只在 `display-mode: standalone` 时生效 |
| 「添加主机」按钮占满整个侧栏底 | `button.block { width: 100% }` | 收窄成按内容宽（0.1.22 又回调：24px 太小，见第十二节） |

顶栏这条是新加的断言：`monTop === 0`（顶栏贴住应用顶端）与 `monH ≤ 32`。
之前没有任何测试量过它，所以"空着一条"能一直躺在那里。

### 11.2 下载：先问存哪儿

以前只有一个按钮，点了直接 `a.download`：文件进了浏览器的下载目录，
**页面既拿不到真实路径，也管不了重名**——所以才会出现"我刚下载的文件去哪了"。

现在点下载先弹窗，两个落点：

| 落点 | 走哪条路 | 完成后能告诉你什么 |
|---|---|---|
| **NAS 上**（默认） | `POST /api/sftp/save-to-nas`（NDJSON：plan / progress / done） | **完整绝对路径**，写进传输记录，点一下即可复制 |
| 这台电脑 | 原来的 Blob + `a.download` | 只能说"系统「下载」文件夹 + 文件名"（浏览器不把路径给页面） |

默认值 `/vol1/@appshare/sshapp`：`@appshare` 是 NAS 上各应用的共享目录，
文件管家与局域网都能直接看到；应用私有目录（`@appdata`）用户根本进不去。
目录可改，但服务端把写权限卡在 `SSHAPP_SAVE_ROOT`（默认 `/vol1/@appshare`）之下——
`dir` 是前端传的，不设天花板就等于开了一个"往 /etc 写文件"的通道。

### 11.3 几个刻意的选择

| 选择 | 理由 |
|---|---|
| 同名**自动改名** `名字 (1).ext`，不弹"要覆盖吗" | 下载是"另存一份"，静默盖掉已有文件比多一个序号危险得多；真实名字会显示在列表里 |
| 记住上次选的落点（`sshapp.dl.target.v1`） | 连着下几个文件时不该每次重选；但目录不跟着猜，仍用默认值 |
| 本机下载不显示路径 | 浏览器沙箱里 `a.download` 的保存位置不可知，宁可说"下载文件夹"也不编一个路径 |
| 没有做"选择保存位置"（File System Access API） | 只在 Chromium 系桌面可用，NAS 内嵌 WebView 与手机上直接不可用；做了反而两条路体验不一致 |

### 11.4 实现落点

| 文件 | 改动 |
|---|---|
| `backend/lib/sftp.js` | 新增 `saveToLocal(localDir, remotePath, {overwrite, onPlan, onProgress, signal})` + `_localTarget()`；读远端流 → 写本地流，取消即双端销毁并删半成品 |
| `backend/server.js` | `GET /api/sftp/save-dir`、`POST /api/sftp/save-to-nas`（NDJSON）、`SAVE_ROOT` / `SAVE_DIR` / `checkSaveDir()` |
| `frontend/download.js`（新增） | 落点弹窗：目标记忆、目录校验（含 Windows 路径透传）、按钮文案随目标变化 |
| `frontend/files.js` | `openDownload`（弹窗）/ `downloadLocal`（原逻辑）/ `saveToNas` + `save` 队列 runner；`download` 保留为 `downloadLocal` 的别名给脚本用 |
| `frontend/transfers.js` | `save` 任务的图标与文案；完成行显示"已保存到 <路径>"，点击复制 |

### 11.5 回归

| 套件 | 结果 |
|---|---|
| `npm test` | 全部通过；**SFTP 200 项**（新增 9：save-dir、NDJSON、总字节、落地路径、同名自动改名、越界 400、目录 400、审计） |
| `npm run verify:ui` | **文件 37 项**（新增 8：弹窗带文件名、默认落点与目录、按钮文案、切本机后收起目录、本机下载写明去向、NAS 落地文件内容一致、路径可复制） |

### 11.6 @appshare 的权限：一个必须写下来的坑

第一次真机跑「下载到 NAS」直接 `EACCES: mkdir '/vol1/@appshare/sshapp'`。原因不是代码：

| 事实 | 后果 |
|---|---|
| `/vol1/@appshare` 是 `root:root` `000`，各应用的子目录由**各自的用户**拥有（`dlt` / `quark` / …） | 应用自己 `mkdir` 一定失败 |
| fnOS 的 `cmd/install_callback` 以**应用用户**（`uid=949 sshapp`）执行，不是 root | 在回调里建目录也不行（试过，日志里能看到 uid） |

所以这个目录必须由一次**特权的**操作建好。三处一起处理：

1. 真机上一次性的 `mkdir + chown sshapp:sshapp + chmod 770`（已做）；
2. `scripts/deploy-fpk.sh` 在安装后补一遍（幂等），我们自己的部署流程不会再踩；
3. `cmd/install_callback` / `upgrade_callback` 仍然写 `mkdir -p`——以应用身份大概率失败，
   但留着不花钱，将来 fnOS 放开权限就自动生效。

更关键的是**不让功能整个坏掉**：`GET /api/sftp/save-dir` 会真的 `mkdir + access(W_OK)` 试一次，
不可写时返回兜底目录 `<DATA_ROOT>/share` 并带 `writable:false`，前端在弹窗里明说
「NAS 共享目录不可写，已改用 …」。用户永远能看到文件落在哪，而不是遇到一个 500。

`checkSaveDir()` 的允许范围也相应放宽到「`SSHAPP_SAVE_ROOT` 之下 **或** 兜底目录之下」，
两条路都堵住了任意路径写。

## 十二、「添加主机」回调到正常尺寸并居中（0.1.22，2026-12-04）

第十一节把它从「占满侧栏」压到 24px 高、11.5px 字、贴左边——矫枉过正：在 500px 宽的侧栏里
只占 1/5，看着像个次级小图标，而不是新建操作的主入口。

这一版按「比整条小、但仍然是按钮」的中间值重做：

| 项 | 0.1.21 | 0.1.22（桌面） | 0.1.22（手机） |
|---|---|---|---|
| 高度 | 24px | **32px** | **40px** |
| 字号 | 11.5px | 13px | 14px |
| 宽度 | 内容宽（≈82px） | `min-width: 168px` | `min-width: 172px` |
| 位置 | 贴左 | **整条底栏居中** | 居中 |

同时收掉一个遗留的空带：会话页签下只把按钮 `hidden`，`.sessions-foot` 还在，
于是底部留着一条 16px 的灰带 + 分隔线。现在整条底栏一起隐藏
（`.sessions-foot[hidden] { display: none }`，因为 `display:flex` 会盖掉 UA 的 `[hidden]` 规则）。

回归：`npm test` 824 全通过、`verify:ui` 328 全通过；`shot-mobile.mjs` 多存一张
`shots/24-mobile-drawer.png`，抽屉里的按钮位置从此有视觉基线可比。

## 十三、上传按钮不再「常挂选中态」（0.1.23，2026-12-04）

0.1.19 把上传按钮做成"默认就亮着"：`background: var(--accent-weak)` + `border-color: #bcd7fb`。
问题是这一组样式正是整个应用里 `:hover` 的样子——于是它看起来**一直处于被选中/按下状态**，
用户会怀疑是不是有个没关掉的模式（反馈原话：「上传按钮貌似一直是选中状态」）。

改成：

| 状态 | 样式 |
|---|---|
| 常态 | 透明底 + 透明边框，仅图标用主题蓝 `var(--accent)` = `#1677ff` |
| 悬停 / 按下 | 浅蓝底 `var(--accent-weak)` + 边框 `#bcd7fb`，与其它图标按钮同一套反馈 |

显眼靠"颜色"而不是"底色"：工具栏里只有它是蓝的，扫一眼就能找到；同时不会跟选中态混淆。
断言也跟着改（`shot-files.mjs`）：从"默认有底色"改成"底色透明 **且** 图标为 `rgb(22,119,255)`"，
两个条件一起抓，避免以后有人只改颜色不改底色又滑回去。

## 十四、整体字号与图标放大到「能长时间看」的尺寸（0.1.26，2026-12-04）

反馈原话：「整的文字以及图标都太小了，看看 Finallyshell 他的大小才是合适的」。
对照 `reference/finallyshell/docs/screenshots/main-zh-CN.png`（1080×705）逐块量：

| 部位 | Finallyshell | 我们（0.1.25） | 现在 |
|---|---|---|---|
| 正文 / 列表项 | 12–13px | **11px** | **13px** |
| 次要文字（地址、单位） | 11px | 10–10.5px | 12.5px |
| 徽标 / 角标 | 11px | 9–10px | 12px |
| 工具栏图标 | 16px | **14px** | **16px** |
| 图标按钮热区 | 26–28px | 24px | 26px |
| 终端字号 | 14px | 13px | 14px |
| 文件表行高 | ~24px | 23px | 26px |

顺带把 `docs/05 §9 原则 3` 的「字号下限 13px 桌面 / 14px 移动」真正落地：
`--fs` 由 12px 改为 13px（此前这个变量定义了却没人用，全站是逐处写死的 px）。

### 14.1 放大字号时被撑坏的三处

| 现象 | 原因 | 修法 |
|---|---|---|
| 窄窗口下面板页签变成**竖排中文**（「文／件」） | `.tab` 没有 `white-space: nowrap`，5 个页签在 390px 面板里被 flex 压扁 | `.tab { flex: none; white-space: nowrap }`，`.panel-tabs` 横向滚动（滚动条隐藏） |
| 文件表「修改时间」显示成 `2026-12-04 19…` | 13px 下 16 个字符要 ~140px，列宽还是 124/112px | 桌面列宽 124 → **142px**；窄屏不压列宽了，改 `.ftable { min-width: 560px }` 让外层横向滚动，信息一条不少 |
| 文件表行挤成一团 | 行高 23px 是按 11px 字算的 | 表头/行高 23 → **26px** |

页签竖排是最值得记的一条：**中文标签在 flex 容器里被压缩时不会溢出，而是换行**，
所以"没有横向滚动条"不等于"排版没问题"，必须看截图。

### 14.2 回归

| 套件 | 结果 |
|---|---|
| `npm test` | 824 全通过（无后端改动） |
| `npm run verify:ui` | 328 全通过（文件 37 / 移动 38 / 布局 28） |
| 目视 | `30-layout-wide` / `31-layout-narrow` / `25-mobile-portrait` / `26-mobile-sheet` / `21-tunnels` / `22-audit-full` / `20-transfers-mixed` / `16-editor` 八张逐张过，无截断换行 |

## 十五、开发者改名与 GitHub 开源（0.1.27，2026-12-04）

### 15.1 应用中心的「开发者 / 发布者」

fnOS 应用详情页里的这两栏直接读 `manifest`：

| 字段 | 改前 | 现在 |
|---|---|---|
| `maintainer` | `SSH App Project` | `vinson023` |
| `maintainer_url` | `https://example.invalid` | `https://github.com/vinson023/fnos-ssh-terminal` |
| `distributor` | `SSH App Project` | `vinson023` |

改完必须重新打包安装才生效——`appcenter-cli` 把 manifest 存进自己的库，不像 `@appcenter/sshapp/`
那样能在文件系统里直接看到，所以只能靠「重装 + 应用中心详情页」确认。

### 15.2 开源前必须先做的事：清历史里的口令

仓库能直接推上去，但**历史里的明文口令推上去就永远收不回来了**。开工前先扫：

```bash
git grep -n -E "vinson520|192\.168\.5\.141"     # 工作区
git log --oneline -S"vinson520" --all            # 历史（-S 按内容增删找 commit）
```

实测命中：`docs/01` 的「admin / 口令」、`docs/09` 的操作步骤、以及 10 个 `gen-batch-*.mjs`
的内网测试地址。处理分两步：

1. **工作区脱敏**：口令 → `REDACTED`，内网地址 → `192.168.1.100`（占位）；
2. **重写历史**：`git filter-repo --replace-text`（`pip install git-filter-repo`，
   Git for Windows 自带的 `filter-branch` 在含中文路径的树上不可靠）：

   ```bash
   printf 'vinson520==>REDACTED\n192.168.5.141==>192.168.1.100\n' > /tmp/redact.txt
   python -m git_filter_repo --force --replace-text /tmp/redact.txt --prune-empty never
   ```

校验要遍历全部 commit，不能只看 HEAD：

```bash
for c in $(git rev-list --all); do git grep -l "vinson520" $c 2>/dev/null; done   # 应无输出
```

`tools/nas.py` 的 `NAS_HOST` 默认值也因此变成占位 `192.168.1.100`，真实部署时用环境变量传：

```bash
NAS_HOST=<NAS 地址> NAS_PASSWORD=<口令> bash scripts/deploy-fpk.sh
```

> 教训：口令不该出现在任何会被提交的文件里。`tools/nas.py` 早就改成读环境变量了，
> 但**文档里的示例**把它写回去了——脱敏扫的是整个仓库，不是只看代码。

### 15.3 顺手修掉的部署脚本硬编码

`build-fpk.sh` / `deploy-fpk.sh` 原本写死 `ROOT=D:/SSH`，换个目录就废。改成按脚本位置推导：

```bash
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NAS_PY="$(cygpath -w "$ROOT/tools/nas.py")"   # MSYS_NO_PATHCONV=1 时 Windows python 要真实盘符
```

第二条是踩出来的：脚本 `export MSYS_NO_PATHCONV=1` 之后，`/d/SSH/tools/nas.py` 会被
Windows 版 python 解析成 `D:/d/SSH/tools/nas.py`。

### 15.4 开源产物

| 项 | 内容 |
|---|---|
| 仓库 | https://github.com/vinson023/fnos-ssh-terminal（public） |
| 许可证 | MIT（`LICENSE`） |
| 门面 | `README.md`：为什么在 NAS 上做 SSH、功能表、架构图、安装（fpk / 源码）、环境变量、安全设计、已知限制 |
| 未入库 | `.gitignore` 已排除 `fnos`/`fnos-admin`（浏览器会话 token）、`reference/`（第三方源码）、`dist/`、`node_modules/`、`data/` |
| 体积 | 追踪文件约 2 MB（其中 `shots/` 2.1 MB 是验收截图，README 直接引用） |

## 十六、GitHub Release 与安装包附件（v0.1.27）

### 16.1 fpk 是在 NAS 上产出的，不在本地

`fnpack build` 只有 fnOS 环境里才有，所以本地 `dist/` 里只有 `sshapp-pkg.tar.gz`（待打包的目录树），
真正的 `.fpk` 落在 NAS 的 `/tmp/fpkbuild/sshapp/sshapp.fpk`。发版时要先取回来：

```bash
NAS_HOST=<NAS 地址> NAS_PASSWORD=<口令> python tools/nas.py get \
  /tmp/fpkbuild/sshapp/sshapp.fpk "$(cygpath -w dist/fnos-ssh-terminal-0.1.27.fpk)"
```

`cygpath -w` 不能省：`MSYS_NO_PATHCONV=1` 下 `/d/SSH/...` 交给 Windows 版 Python 会变成 `D:/d/SSH/...`。

### 16.2 发版命令

```bash
gh release create v0.1.27 dist/fnos-ssh-terminal-0.1.27.fpk \
  --title "v0.1.27 — 首个开源版本" --notes-file dist/release-notes-0.1.27.md
```

注意点：

| 坑 | 说明 |
|---|---|
| 版本号三处必须一致 | `sshapp/manifest`、`sshapp-src/package.json`、tag 名；`/api/health` 读的是 package.json |
| 资产名带版本 | `fnos-ssh-terminal-0.1.27.fpk` 而不是 `sshapp.fpk`，下载列表里一眼能看出是哪版 |
| 上传后要回验 | `gh release download` 下来比 md5，确认不是半截文件（本次 `9cb0de52…`，2 148 117 字节） |
| tag 指向 | 默认指向当前 HEAD，发版前确认 `git status` 干净、manifest 已提交 |

### 16.3 包未签名

`fnpack build --nosign`，安装时 fnOS 会提示「来源未知」。这是刻意的：签名需要 fnOS 开发者证书，
当前只是自用分发。README 与 Release 说明里都写明了，避免用户以为包有问题。

## 十七、一个安装包同时支持 x86_64 与 arm64（0.1.28）

### 17.1 先确认「到底需不需要单独的 ARM 包」

`manifest` 是 `platform=all`，但这只是声明；真正的判据是**包里有没有与 CPU 绑定的文件**。
逐个读 magic 的结果：1112 个文件里只有 1 个非文本——`ssh2/util/pagent.exe`（PE）。

它不是源码编出来的，是 `ssh2` 自带的 Windows Pageant 密钥代理。`ssh2/lib/agent.js:391` 的条件是：

```js
if (process.platform === 'win32' && !WINDOWS_PIPE_REGEX.test(path)) {
  return (path === 'pageant' ? new PageantAgent() : new CygwinAgent(path));
}
```

Linux 上永远走不到，而且 `EXEPATH` 只是 `path.resolve()`，不在加载时 stat，删掉文件不会报错。
删了之后包内 ELF / PE / Mach-O / `.node` 全为 0 —— **ARM 不需要单独打包**。

> 结论写在 README「支持架构」：一个包，x86_64 与 arm64 通用；armhf 未实机验证。

### 17.2 把「跨架构」变成构建期约束

原来的检查只找 `*.node`，漏得太多（ELF 可执行、PE、Mach-O 都看不见）。换成 `scripts/check-arch.mjs`：

| 判据 | 覆盖 |
|---|---|
| 后缀 `.node` `.so` `.dylib` `.dll` `.exe` `.a` `.o` | 明显的一眼命中 |
| magic `7f454c46` | ELF（x86/ARM 的 Linux 可执行） |
| magic `4d5a` | PE（Windows） |
| magic `fe ed fa ce/cf`、`ca fe ba be`、`ce fa ed fe`、`cf fa ed fe` | Mach-O（macOS 大小端） |
| 软链跳过 | `node_modules/.bin` 全是软链，跟着走会重复计数 |

自测过「守卫真的会拦」：往包里塞一个 `\x7fELF` 开头的假文件，退出码 1 并指出路径；
删掉后回到 0、扫描 1107 个文件。**只打印 OK、不真正退出非 0 的检查等于没有检查**，
这类脚本一定要故意塞坏数据验一次。

### 17.3 发布

| 项 | 值 |
|---|---|
| 版本 | 0.1.28（manifest / package.json / tag 三处一致） |
| 附件 | `fnos-ssh-terminal-0.1.28.fpk`，2 120 851 B，md5 `2769b031…` |
| 回验 | `gh release download` 取回比 md5，一致；`/releases/latest` 已指向 v0.1.28 |
| 注意 | 发布用的包是**从 NAS 取回的**（`fnpack` 只在 fnOS 里有），取回后又在本地跑了一遍 `check-arch` 终检 |

## 十八、「清缓存」清的是会话端，不是浏览器（0.1.29）

一开始按「浏览器缓存」做了——列 `localStorage`、清一遍、刷新页面。用户回了一句：
「我的意思是我要一个清除会话端缓存的功能」。两件事完全不同：

| | 浏览器缓存 | 会话端缓存（这次做的） |
|---|---|---|
| 解决什么 | 改了 CSS 页面还是旧样子 | `rm -rf` 了目录，Tab 补全还在往那儿跳 |
| 清掉的代价 | 命令历史、分栏、下载位置全没了 | 下一次补全慢几十毫秒 |
| 在哪清 | 设置 / 开发者工具 | 会话工具条「清缓存」（0.1.30 起改名「刷新缓存」） |

清浏览器缓存是个"代价很大、收益模糊"的动作，用户点之前得下决心；清会话缓存是无损的，
点错了也没损失。所以两者不该合并成一个按钮——这也是最初那版最根本的问题。

### 18.1 会话上挂了四份缓存，各自会怎么变陈旧

| 字段 | 是什么 | 什么时候过期（不清的话） |
|---|---|---|
| `homeCache` | `realpath('.')` 的结果 | 很少变；换 shell 或改 `$HOME` 时会错 |
| `completeDirs` | Tab 补全列过的每个目录 | 目录删了/改名了仍然给出旧列表 |
| `cmdCache` | 扫 `/usr/bin` 等得到的命令表 | 5 分钟。刚装的命令补不出来 |
| `envCache` | `PATH` / alias / 函数（读 `.bashrc`） | 改了 `.bashrc` 之后还是旧的 |

在这之前，唯一的解法是断开重连——而那会把正在跑的命令一起杀掉。这就是这个按钮存在的理由。

### 18.2 四个决定

| 决定 | 理由 |
|---|---|
| 放会话工具条（`命令 / 清缓存 / 关闭会话`） | 它是会话级动作，和"刷新主机列表"无关；左栏底部那个位置语义不对 |
| 不弹确认框 | 无损操作。弹确认等于告诉用户"这很危险"，反而让人不敢点 |
| 带 `sessionId`，只清这一个 | 同一用户可能同时连着三台机器，清 A 不该让 B 的补全白扫 |
| 提示里报数量 | `已清除会话缓存：1 个目录` 比 `清除成功` 有用；空缓存时说"本来就没有"，不假装做了事 |

### 18.3 一个会炸的细节

`completeCommand()` 第一行就是 `cache.list`，把 `cmdCache` 清成 `null` 必然 TypeError——
表现是「清完缓存之后补全直接 500」，比不清还糟。所以置成 `{ at: 0, list: null }`。
测试里专门留了一条「清完补全仍正常」，就是为了钉住这个。

「家目录」这种基础设施不单独报——它几乎每次都在，列进提示只是噪音。
只有真清掉了目录列表 / 命令表 / 环境变量，才逐项列出来。

### 18.4 回归

| 套件 | 结果 |
|---|---|
| `npm test` | 全通过（新增 `test-cache-api.mjs` 15 项） |
| `verify:ui` | 全通过（文件面板 46 项，含 7 项清缓存断言） |
| 后端覆盖 | 无会话时返 0 不报错 / 真清掉目录缓存（`dirs >= 1`）/ 清完补全仍正常 / 带 `sessionId` 只动一个、另一个的缓存原样在 / 会话不存在返 0 且不误清 |
| 前端覆盖 | 连接后才出现 / 标题写明"不动本地" / 提示里带真清掉的条目 / 确实打到 `/api/cache/clear` / localStorage 一项不少 |

## 十九、「清屏」和「刷新缓存」不是一回事（0.1.30）

0.1.29 的按钮叫「清缓存」，用户连上会话后点了一下，弹出的是「这个会话本来就没有缓存，不用清」——
他要的其实是**把屏幕上那一堆 sudo usage 擦掉**。这不是文案不清，是两个动作被塞进了一个按钮。

| | 清屏 | 刷新缓存 |
|---|---|---|
| 动的是哪一层 | 浏览器里的 xterm 渲染层（本地） | NAS 端会话上挂的四份缓存 |
| 发不发数据 | 只发一个 `Ctrl+L`（0x0c） | 一次 `POST /api/cache/clear` |
| 解决什么 | 屏幕上滚了三百行看不清提示符 | `rm -rf` 了目录，Tab 补全还在往那儿跳 |
| 频率 | 一天几十次 | 一周一次 |

### 19.1 为什么是「本地清 + Ctrl+L」两步

只做其中一步都不对：

- **只发 `Ctrl+L`**：bash 的 readline 打的是 `ESC[2J`，只清可视区，鼠标往上一滚旧输出全回来了。
- **只调 `term.clear()`**：xterm 把滚动区一起清掉，但提示符也跟着没了，光标停在左上角——
  用户对着一块纯黑屏，不知道还能不能打字。这个状态比不清还难受。

所以先 `term.clear()`（连滚动区），再给 shell 一个 `0x0c` 让它自己重画提示符。
用 Ctrl+L 而不是本地补一行假提示符：提示符里的目录、git 分支、venv 都是 shell 现算的，我们猜不出来；
而且 Ctrl+L 是 readline 自己的绑定，**正在输入但没回车的半行会被保留**。

不再多说一句的原因：`term.clear()` 之后 `term.focus()` 要把焦点还给 xterm 的隐藏 textarea，
否则点完按钮直接打不了字——这个坑在点「命令」按钮时已经踩过一次。

### 19.2 按钮怎么排（以及为什么最后只留了一个）

第一版把两个按钮并排放：`命令 | 清屏 | 刷新缓存 | 关闭会话`，还给「刷新缓存」加了 `.desktop-only`
（手机工具条挤不下）。用户接着问了一句：「刷新缓存还有什么作用？有必要保留吗？」

把代码翻出来对了一遍，答案是「不值得」：

| 缓存 | 影响什么 | 自己多久会好 | 手动刷省多少 |
|---|---|---|---|
| `completeDirs` | **只影响灰字预览** | 60 秒 | ≤ 60 秒 |
| `cmdCache` | 命令名补全 | 5 分钟 | ≤ 5 分钟 |
| `envCache` | PATH / alias / 函数 | 10 分钟 | ≤ 10 分钟 |
| `homeCache` | `realpath('.')` | 会话期内基本不变 | ≈ 0 |

关键反证在 `completePath()` 里：`const cached = opts.auto ? readDirCache(...) : null` ——
**只有 `auto`（灰字预览）读缓存，显式 Tab 永远实时列目录**。所以 0.1.29 立的那个理由
（「rm -rf 了目录，Tab 补全还在往那儿跳」）其实不成立，最多是那行灰字晚 60 秒。

真正还剩的场景只有一个：同一个会话里刚 `apt install` 了新命令、或 `source ~/.bashrc`
加了 alias，希望补全**立刻**认识它。等 5～10 分钟它也会自己好，敲一句 `hash -r` 也行。

于是按钮撤掉，`POST /api/cache/clear` 保留（`test-cache-api.mjs` 那 15 项靠它，排障也用）。
理由不只是「没用」——上一轮刚验证过代价：两个带「清」字的按钮挨着，用户自己就点错过一次。
按 Tab 永远是实时的这一点，写进了接口注释里，避免下一个人再把按钮加回来。

### 19.3 回归

| 套件 | 结果 |
|---|---|
| `verify:ui` | 文件面板 48 项（清屏 7 项 + 按钮已撤 3 项） |
| 清屏覆盖 | 按钮存在且文案/标题正确 / 清前有输出 / 清后可视区无旧输出 / 滚动区也空 / 提示符被重画回来 / 空屏再清一次幂等 / 会话没被断 |
| 撤按钮覆盖 | 工具条上不再有含「缓存」的按钮 / 前端不再加载 `cache.js` / `POST /api/cache/clear` 仍返 `{ok,sessions,…}` |
| 假 shell 补的一条 | 收到 `0x0c` 时回 `ESC[H ESC[2J` + `root@fake:~# `——真机 readline 就是这个行为，假 shell 不回这一下，断言就只能靠猜 |
| `npm test` | 全通过（缓存接口 15 项未受影响） |

## 二十、正式版 1.0.0：签名包与 data-share 共享目录（2026-12-16）

### 20.1 决策（用户确认）

| 问题 | 决定 |
|---|---|
| G1 共享目录 | 改成声明 `data-share`（系统自动建目录并授予 ACL），不再 root 手工补建 |
| 签名位置 | **Windows 本机**签名后再传包；私钥不上 NAS |
| 包名 `sshapp` | 保持不动 |
| ARM | 无真机；x86 与 ARM 合在**一个 FPK**（`platform=all`，包内零架构相关二进制） |
| 版本号 | 签名版发 `1.0.0` |
| 上架目标 | 先只做「应用中心手动安装签名包」验证 |

### 20.2 改了什么

- `sshapp/config/resource`：声明 `data-share.shares = [{ name: "sshapp/downloads" }]`。
  安装时 fnOS 创建 `/vol1/@appshare/sshapp/downloads`（`sshapp:sshapp 700`）与
  `/var/apps/sshapp/shares/downloads` 软链，并把绝对路径写入 `TRIM_DATA_SHARE_PATHS`。
- `backend/server.js`：`SAVE_DIR` 优先级改为 `SSHAPP_SAVE_DIR` → `TRIM_DATA_SHARE_PATHS[0]` →
  `<SAVE_ROOT>/sshapp/downloads`；`SAVE_ROOT` 天花板与兜底目录不变。
- `frontend/download.js`：拿不到默认目录时的兜底文案改为 `/vol1/@appshare/sshapp/downloads`。
- `cmd/install_callback`、`cmd/upgrade_callback`：删掉无效的 `mkdir/chown`（回调以 `uid=949 sshapp` 运行，
  `/vol1/@appshare` 是 `root:root 000`），改为无操作；`deploy-fpk.sh` 里的 root 手工建目录也删除。
- `scripts/build-signed.sh`（新）：`build-fpk.sh` 组装 → 本机 fnpack 1.3.4 `cert status` 检查 →
  `fnpack build` → 复制到 `dist/fnos-ssh-terminal-<version>.fpk` → 校验 `META-INF` 三项且包内无 `.key`。
- `scripts/deploy-fpk.sh`：改为「校验是签名包 → 上传 `/tmp/sshapp.fpk` → 备份 → 卸载 → 安装 → 恢复 → 启动」，
  不再在 NAS 上 `fnpack build --nosign`，也不再需要 NAS 上有 `fnpack` 才能正式部署。

### 20.3 真机验证（192.168.5.141，fnOS 1.2.1202）

- 先 `rmdir` 掉之前 root 手工建的 `/vol1/@appshare/sshapp`（当时为空），再安装 1.0.0：
  系统自动重建 `/vol1/@appshare/sshapp`（`root:root 000`）+ `downloads`（`sshapp:sshapp 700`），
  `/var/apps/sshapp/shares/downloads` 软链存在；`runuser -u sshapp` 写入探针成功。
- 进程环境：`TRIM_DATA_SHARE_PATHS=/vol1/@appshare/sshapp/downloads`；
  `GET /app/sshapp/api/sftp/save-dir` → `{"dir":".../downloads","writable":true,"exists":true}`。
- `appcenter-cli install-fpk /tmp/sshapp.fpk` 走完 `Verifying files` → `Installation complete`，应用 `running`；
  `/api/health` 返回 `1.0.0`；首页资源 `app.css?v=0.2.21` / `app.js?v=0.2.19` / `download.js?v=0.1.1`。
- 签名包 `dist/fnos-ssh-terminal-1.0.0.fpk`：`META-INF/signature.json` 的 `certificate_sha256`
  = `4e08dce6…915af`（与证书指纹一致），`developer.crt` 与 `D://飞牛开发者证书//developer.crt` 逐字节一致。

### 20.4 回归

| 套件 | 结果 |
|---|---|
| `npm test` | 退出码 0，0 失败 |
| `verify:ui` | 339 项全过（48 / 64 / 35 / 28 / 30 / 68 / 38 / 28） |

### 20.5 仍待办

- ARM64 真机安装验证（当前仅静态跨架构校验；`platform=all` 单包）。
- 若后续提交开发者中心：包名需与开发者中心登记的应用名一致（参见 NAS 上 `com.vinson023.aria2` 的先例，
  其网关路径为去点号的 `/app/com-vinson023-aria2`）——本轮按用户决定保持 `appname=sshapp`，仅做手动安装验证。

