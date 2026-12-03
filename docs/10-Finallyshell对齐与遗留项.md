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
