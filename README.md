# 飞牛 SSH 终端

> 跑在飞牛 fnOS 上的 SSH 客户端：**连接由 NAS 发起，浏览器只作显示与输入**。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/Node-22-339933)
![fnOS](https://img.shields.io/badge/fnOS-x86%20%7C%20ARM-lightgrey)
![Deps](https://img.shields.io/badge/deps-5%20%C2%B7%20no%20native-brightgreen)
[![Release](https://img.shields.io/github/v/release/vinson023/fnos-ssh-terminal)](https://github.com/vinson023/fnos-ssh-terminal/releases/latest)

![宽屏界面](shots/30-layout-wide.png)

<p align="center">
  <img src="shots/25-mobile-portrait.png" width="260" alt="手机端">
</p>

## 为什么要在 NAS 上做 SSH

浏览器直连 SSH 需要一层 WebSocket → TCP 的转发，凭据散落在每台电脑的浏览器里，谁连了哪台机器也无从追溯。
把 SSH 客户端放进 NAS，换来三件事：

1. **单一出口**：所有 SSH 流量从 NAS 出，目标机看到的是 NAS 的地址，不是各自电脑的地址；
2. **凭据集中**：口令以 AES-256-GCM 加密落在 NAS 本地，浏览器只拿到一次性会话，刷新页面不丢连接；
3. **可审计**：谁在什么时候连了哪台机器、连了多久、退出码是多少，全部留痕并可导出。

## 功能

| 模块 | 能力 |
|---|---|
| 主机 | 密码 / 私钥认证、跳板机、SOCKS5 代理、主机指纹 TOFU 校验、按主机设置编码（UTF-8 / GBK / Big5） |
| 终端 | xterm.js 多页签、断线可重新附着（detach / attach）、回放缓冲、命令补全、快捷命令、一键清屏（连滚动区） |
| 文件 | SFTP 文件面板：列表 / 新建 / 重命名 / 删除 / 改权限 / 目录树，文本编辑器带语法高亮与编码判定 |
| 上传 | 两种来源：**这台电脑的文件**、**NAS 上已有的文件**；默认落到当前目录 |
| 下载 | 两种落点：**存回 NAS**（默认系统共享目录 `/vol1/@appshare/sshapp/downloads`，由 `data-share` 声明、安装时自动创建）或**下载到这台电脑**，并显示完整落地路径 |
| 传输 | 队列、并发、实时进度、暂停 / 继续 / 取消；服务端直拷（NAS → NAS 不经浏览器） |
| 隧道 | 本地 / 远程 / 动态（SOCKS5）转发，运行态显示连接数、上下行字节与行内错误 |
| 审计 | 按用户、主机、时间筛选，统计时长与退出码，导出 CSV |
| 移动端 | 响应式布局、抽屉式主机列表、底部导航，可添加到主屏当 App 用 |

## 架构

```
浏览器 (xterm.js + 原生 JS)
   │  HTTPS + WebSocket（同源，仅 /app/sshapp）
   ▼
fnOS 统一网关（注入 X-Trim-Userid，转 Unix Socket）
   │
   ▼
Node 22 服务（express + ws + ssh2）
   ├─ 会话池  ── ssh2 ──▶ 目标主机（唯一出口）
   ├─ 文件    ── ssh2 SFTP channel（复用同一条连接，不二次认证）
   ├─ 隧道    ── ssh2 forwardOut / forwardIn
   └─ 存储    ── hosts.json / secrets.enc / audit.log（按用户隔离）
```

| 目录 | 说明 |
|---|---|
| `sshapp-src/backend/` | 服务端：`server.js` 入口，`lib/` 下是会话、SFTP、隧道、监控、审计、密文库 |
| `sshapp-src/frontend/` | 前端：无框架、无构建步骤，`index.html` + 原生 JS/CSS + xterm.js |
| `sshapp-src/scripts/` | 单元测试与 CDP 截图验证脚本 |
| `sshapp/` | fnOS 包目录（`manifest`、生命周期脚本 `cmd/`、桌面入口 `app/ui/`） |
| `scripts/` | `build-fpk.sh` 组装包目录、`deploy-fpk.sh` 远程构建安装、`test-proxy.mjs` 等 |
| `tools/` | `nas.py`（paramiko 远程执行）、真机验证脚本 |
| `docs/` | 设计文档、验收报告、部署手册、品牌资源说明 |

依赖只有 5 个（express / ws / ssh2 / iconv-lite / xterm），**零原生模块**，因此 `platform=all`，x86 与 ARM 的 fnOS 都能装。

## 安装

### 方式一：直接下载安装包（推荐）

到 [Releases](https://github.com/vinson023/fnos-ssh-terminal/releases/latest) 下载
`fnos-ssh-terminal-<版本>.fpk`，在 fnOS「应用中心 → 手动安装」里选中它。

**1.0.0 起为开发者证书签名的正式包**（包内 `META-INF/` 带签名，安装时系统会联网校验证书）；
更早的 0.1.x 为本地调试用的未签名包，安装会提示「来源未知」，选继续即可。
依赖 `nodejs_v22` 会自动带上；`platform=all` 单包同时支持 x86_64 与 ARM64（ARM 仅做过静态跨架构校验，未在真机安装验证）。

装好从桌面「SSH 终端」进入，或访问 `http://<NAS>:5666/app/sshapp`。

### 方式二：自己构建 fpk

在开发机上构建（需要 Node 22、fnpack 1.3.3+、已用 `fnpack cert import` 导入本机开发者证书）。
**签名在 Windows 本机完成，私钥不上 NAS**：

```bash
cd sshapp-src && npm install
cd .. && bash scripts/build-signed.sh       # 组装 + fnpack build 签名 → dist/fnos-ssh-terminal-<版本>.fpk
NAS_HOST=<NAS 地址> NAS_PASSWORD=<root 口令> bash scripts/deploy-fpk.sh   # 上传并安装这个签名包
```

`build-signed.sh` 会先跑 `build-fpk.sh` 组装 `sshapp/` 与跨架构守卫，再调 fnpack（默认取文档包里的
`fnpack-1.3.4-windows-amd64.exe`，也可用 `FNPACK=` 指定）执行 `fnpack build`，并检查产出确有
`META-INF/{signature.json,checksums.json,developer.crt}`、包内无 `.key`。

`deploy-fpk.sh` 的流程是「校验签名 → 上传 → 备份数据 → 卸载 → 安装 → 回填数据 → 启动」：`appcenter-cli`
没有 upgrade 命令，覆盖安装是 no-op，只能走这条路。凭据只从环境变量读，脚本里没有任何硬编码。

不想让脚本连 NAS，也可以把打好的 `dist/fnos-ssh-terminal-<版本>.fpk` 拿到应用中心手动安装。


### 方式三：源码直接跑（开发用）

```bash
cd sshapp-src
npm install
DATA_DIR=./data PORT=18080 ALLOW_ANON=1 node backend/server.js
# 打开 http://127.0.0.1:18080/app/sshapp
```

`ALLOW_ANON=1` 只在本地调试时用：正式环境身份由网关注入 `X-Trim-Userid`，没有网关注入就拒绝请求（fail-closed）。

### 支持架构

**只有一个安装包，x86_64 与 arm64 通用**——不需要按机型挑文件。

| 架构 | 支持 | 说明 |
|---|---|---|
| x86_64 | ✅ | 主流迷你主机 / 软路由 / 成品 NAS |
| arm64 | ✅ | ARM 开发板、部分成品 NAS |
| armhf（32 位） | ⚠️ | 理论可用，未实机验证；需 fnOS 能提供 `nodejs_v22` |

依据是包里没有任何与 CPU 绑定的东西：5 个依赖全是纯 JS，无 `.node` 原生模块，也不自带 node
（运行时用 fnOS 的 `nodejs_v22` 依赖应用）。`manifest` 的 `platform=all` 对应的就是这个事实。
构建时 `scripts/check-arch.mjs` 会扫全包 magic，出现 ELF / PE / Mach-O / `.node` 就直接失败，
避免「x86 上能跑、ARM 上装了打不开」这种只在用户机器上暴露的问题。

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` / `SOCKET_PATH` | `18080` / 空 | 设了 `SOCKET_PATH` 就走 Unix Socket（网关模式） |
| `DATA_DIR` | `$TRIM_PKGVAR/data` 或 `./data` | 数据根目录 |
| `MAX_SESSIONS` | `20` | 单用户并发会话上限 |
| `SESSION_TTL_MIN` | `30` | 断开浏览器后会话保留分钟数 |
| `ALLOW_ANON` | 空 | `1` 时允许无网关直连，仅供调试 |

## 安全设计

- **口令不落明文**：`secrets.enc` 为 `{v, kdf:{scrypt}, cipher:{aes-256-gcm}, data}` 信封，`master.key` 权限 600；
- **出站白名单**：默认只允许连接 `10/8`、`172.16/12`、`192.168/16`、`127/8`，避免被当成公网扫描跳板；
- **身份白名单**：`X-Trim-Userid` 先过 `^[A-Za-z0-9_-]{1,64}$`，否则 `../..` 就能越出数据目录；
- **会话回收**：浏览器断开后按 TTL 回收，否则泄漏会话会顶满配额；
- **审计留痕**：连接、命令、SFTP 传输、隧道启停都写 `audit.log`，换 uid 的越权尝试同样记录。

## 开发

```bash
cd sshapp-src
npm test            # 后端与协议单测（代理、会话回收、SFTP、隧道、审计、编码…）
npm run verify:ui   # 用无头 Chrome 跑界面并断言 + 截图到 ../shots/
```

`verify:ui` 同时承担视觉回归：它会把关键页面截图落到 `shots/`，改完样式直接看差异。

打包前的跨架构守卫可以单独跑：

```bash
node scripts/check-arch.mjs sshapp/app/server    # 0 个架构相关二进制才算过
```

## 已知限制

- 上传只支持选文件，不支持整个目录递归；
- 无断点续传，大文件中断需重传；
- ARM64 只验证了包内无架构相关二进制，未在 arm64 真机安装验证（手工安装阶段的上架前待办）；
- 单实例、单机数据，没有多 NAS 同步。

## 许可证

[MIT](LICENSE) © 2026 vinson023
