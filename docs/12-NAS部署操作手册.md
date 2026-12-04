# SSH 终端应用 NAS 部署操作手册

> 适用项目：`D:\SSH`
>
> 目标设备：飞牛 fnOS NAS（当前测试机 `192.168.1.100`）
>
> 当前部署版本：`0.1.26`
>
> 本文对应 `scripts/build-fpk.sh`、`scripts/deploy-fpk.sh` 和 `tools/nas.py` 的实际行为，可用于首次安装和后续更新。

## 1. 部署原理

本项目不是直接把源码目录拷到 NAS 运行，而是按以下流程发布：

1. 在 Windows 项目目录组装 FPK 包目录 `sshapp/`。
2. 将包目录压成 `dist/sshapp-pkg.tar.gz`。
3. 上传到 NAS 的 `/tmp/sshapp-pkg.tar.gz`。
4. 在 NAS 上解包，并用 `fnpack build --nosign` 生成 `sshapp.fpk`。
5. 备份 NAS 上的用户数据。
6. 卸载旧版本，再安装新 FPK。
7. 恢复用户数据并启动应用。

当前生成的是**本地调试免签名 FPK**，仅用于内网测试，不应作为正式签名分发包发布。

### 1.1 为什么采用“卸载 → 安装”

当前 NAS 上的 `appcenter-cli` 没有可用的升级命令；对已安装应用重复执行安装可能是幂等操作，不会真正替换文件。因此更新路径为：

```text
备份数据 → 卸载旧版本 → 安装新版本 → 恢复数据 → 启动
```

卸载可能删除 `/vol1/@appdata/sshapp`，所以部署脚本会先把用户数据复制到平级持久目录：

```text
/vol1/@appdata/sshapp-backup
```

**不要跳过备份步骤。**

## 2. 环境与前置条件

### 2.1 Windows 开发机

需要准备：

- Git Bash。
- Node.js，建议与 NAS 的 `nodejs_v22` 保持大版本一致。
- Python 3。
- Python 依赖 `paramiko`：

```bash
python -m pip install paramiko
```

- 项目目录固定为 `D:\SSH`。当前构建和部署脚本使用 `ROOT=D:/SSH`；如果项目换目录，需要同步修改：
  - `scripts/build-fpk.sh`
  - `scripts/deploy-fpk.sh`

### 2.2 NAS

需要确认：

- NAS 可通过 SSH 连接。
- 账号具有应用安装、卸载、启停权限；当前脚本默认使用 `root`。
- NAS 已安装或可自动安装 `nodejs_v22`，见 `sshapp/manifest` 的 `install_dep_apps`。
- NAS 上存在命令：

```bash
fnpack
appcenter-cli
node
```

- 存储目录 `/vol1/@appdata` 空间充足。

### 2.3 凭据

`tools/nas.py` 从环境变量读取连接信息，不把密码写进脚本：

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `NAS_HOST` | `192.168.1.100` | NAS 地址 |
| `NAS_PORT` | `22` | SSH 端口 |
| `NAS_USER` | `root` | SSH 账号 |
| `NAS_PASSWORD` | 无 | SSH 密码 |
| `NAS_KEY` | 无 | 私钥路径，可与密码二选一 |

不要把真实密码写进本文档、Git 仓库或 shell 脚本。

## 3. 首次部署

### 3.1 打开 Git Bash并进入项目

```bash
cd /d/SSH
```

### 3.2 配置 NAS 密码

交互式输入，避免把密码留在命令历史中：

```bash
read -rsp "NAS password: " NAS_PASSWORD; echo
export NAS_PASSWORD
```

如果使用私钥：

```bash
export NAS_KEY="/d/path/to/private_key"
export NAS_USER="root"
```

目标 NAS 不是默认地址时：

```bash
export NAS_HOST="192.168.1.100"
export NAS_PORT="22"
export NAS_USER="root"
```

### 3.3 检查 SSH 连通性

```bash
python tools/nas.py run "hostname; uname -a; df -h /vol1"
```

### 3.4 安装依赖并执行测试

```bash
cd /d/SSH/sshapp-src
npm install
npm test
cd /d/SSH
```

测试应全部通过。若部署前改动前端，建议再执行界面验证：

```bash
cd /d/SSH/sshapp-src
npm run verify:ui
cd /d/SSH
```

界面验证需要本机 Chrome，并会启动临时测试服务和假 SSH 服务器。

### 3.5 构建并部署

一条命令完成构建、上传、NAS 打包、备份、安装、恢复和启动：

```bash
cd /d/SSH
export MSYS_NO_PATHCONV=1
bash scripts/build-fpk.sh && bash scripts/deploy-fpk.sh
```

也可以拆成两步：

```bash
cd /d/SSH
export MSYS_NO_PATHCONV=1

bash scripts/build-fpk.sh
bash scripts/deploy-fpk.sh
```

> `MSYS_NO_PATHCONV=1` 必须保留。否则 Git Bash 可能把 `/tmp/sshapp-pkg.tar.gz` 等 Linux 路径转换成 Windows 路径，导致上传目标错误。

### 3.6 检查部署结果

```bash
python tools/nas.py run "appcenter-cli status sshapp; appcenter-cli list | grep -i sshapp"
```

预期看到：

```text
running
```

以及包含 `sshapp`、版本号和 `running` 状态的应用列表。

如应用未运行，可手动启动并查看日志：

```bash
python tools/nas.py run "appcenter-cli start sshapp"
python tools/nas.py run "tail -n 100 /vol1/@appdata/sshapp/app.log"
```

随后在 fnOS 桌面打开“SSH 终端”。

## 4. 更新已有版本

更新前先修改 `sshapp/manifest` 中的版本号，例如：

```ini
version=0.1.26
```

然后重新执行完整测试和部署：

```bash
cd /d/SSH
export MSYS_NO_PATHCONV=1

bash scripts/build-fpk.sh && bash scripts/deploy-fpk.sh
```

部署脚本会自动：

1. 重新复制 `sshapp-src/backend`、`frontend`、`package.json` 和 `node_modules`。
2. 校验没有 `.node` 原生模块，确保 `platform=all` 兼容。
3. 校验必需文件和 JSON 配置。
4. 在 NAS 上重新生成 FPK。
5. 备份 `/vol1/@appdata/sshapp/data`。
6. 卸载旧版本并安装新版本。
7. 恢复数据、修正属主和权限并启动。

### 4.1 保留旧 FPK 以便回滚

部署脚本使用 NAS 的 `/tmp/fpkbuild/sshapp/` 作为临时构建目录，下一次部署会覆盖它。需要回滚时，应提前保存旧 FPK：

```bash
python tools/nas.py get /tmp/fpkbuild/sshapp/sshapp.fpk /d/SSH/dist/sshapp-0.1.26.fpk
```

建议按版本号保留 FPK 和发布记录。

## 5. 产物与 NAS 路径

### 5.1 Windows 项目路径

| 路径 | 用途 |
|---|---|
| `D:\SSH\sshapp-src` | 应用源码 |
| `D:\SSH\sshapp` | FPK 包目录 |
| `D:\SSH\dist\sshapp-pkg.tar.gz` | 上传到 NAS 的压缩包 |
| `D:\SSH\scripts\build-fpk.sh` | 本地构建脚本 |
| `D:\SSH\scripts\deploy-fpk.sh` | NAS 安装部署脚本 |
| `D:\SSH\tools\nas.py` | SSH 执行与文件传输工具 |

### 5.2 NAS 路径

| 路径 | 用途 |
|---|---|
| `/tmp/sshapp-pkg.tar.gz` | 上传的临时压缩包 |
| `/tmp/fpkbuild/sshapp` | NAS 临时构建目录 |
| `/tmp/fpkbuild/sshapp/sshapp.fpk` | NAS 生成的 FPK |
| `/vol1/@appcenter/sshapp` | 应用安装目录 |
| `/vol1/@appcenter/sshapp/app.sock` | 应用与 fnOS 网关通信的 Unix socket |
| `/vol1/@appdata/sshapp/data` | 用户数据：主机、密钥库、审计、快捷命令等 |
| `/vol1/@appdata/sshapp/app.log` | 应用日志 |
| `/vol1/@appdata/sshapp/app.pid` | 应用进程号 |
| `/vol1/@appdata/sshapp-backup` | 部署前的用户数据备份 |

### 5.3 网关入口

fnOS 通过 Unix socket 转发请求，不直接暴露 Node.js 端口：

```text
浏览器 /app/sshapp
        ↓
fnOS 统一网关
        ↓
/vol1/@appcenter/sshapp/app.sock
        ↓
Node.js 应用
```

## 6. 部署后验证

### 6.1 基础检查

```bash
python tools/nas.py run "appcenter-cli status sshapp"
python tools/nas.py run "ls -l /vol1/@appcenter/sshapp/app.sock"
python tools/nas.py run "tail -n 80 /vol1/@appdata/sshapp/app.log"
```

重点确认：

- 状态为 `running`。
- `app.sock` 存在。
- 日志中没有 `EADDRINUSE`、模块缺失、权限拒绝或持续重启。

### 6.2 通过网关检查健康接口

```bash
python tools/nas.py run "curl -s --unix-socket /vol1/@appcenter/sshapp/app.sock http://localhost/app/sshapp/api/health"
```

### 6.3 真机端到端验证

仓库提供 `tools/verify-sftp-remote.mjs`，覆盖主机创建、SSH 会话、SFTP、编辑器、隧道、审计、命令输入框和快捷命令。

先上传脚本：

```bash
cd /d/SSH
export MSYS_NO_PATHCONV=1
python tools/nas.py put tools/verify-sftp-remote.mjs /tmp/verify-all.mjs
```

使用 NAS 自身的 Node.js 执行：

```bash
python tools/nas.py run "cd /tmp && TARGET_PASS='<被验证NAS的SSH密码>' UID_HDR=1000 /vol1/@appcenter/nodejs_v22/bin/node /tmp/verify-all.mjs"
```

说明：

- `TARGET_PASS` 是被验证 NAS 的 SSH 密码，不是 fnOS 网页密码。
- `UID_HDR=1000` 是当前验证使用的用户标识。
- 当前脚本会创建测试主机、测试隧道和测试快捷命令；应在测试账号或测试数据可接受的环境执行。
- 当前完整脚本为 85 项验证。

执行后应看到：

```text
结果：全部通过（85 项）
```

## 7. 常见问题

### 7.1 上传文件到了错误路径

原因通常是 Git Bash 开启了路径转换。解决：

```bash
export MSYS_NO_PATHCONV=1
```

然后重新执行部署。

### 7.2 安装后版本没有变化

可能是重复安装被 `appcenter-cli` 当作幂等操作。确认使用部署脚本中的“卸载 → 安装”路径，并检查 `sshapp/manifest` 的版本号。

### 7.3 更新后主机或快捷命令丢失

说明数据备份或恢复失败。立即停止应用，检查：

```bash
python tools/nas.py run "ls -la /vol1/@appdata/sshapp-backup"
python tools/nas.py run "ls -la /vol1/@appdata/sshapp/data"
```

确认备份内容存在后，恢复数据：

```bash
python tools/nas.py run "appcenter-cli stop sshapp"
python tools/nas.py run "mkdir -p /vol1/@appdata/sshapp/data && cp -a /vol1/@appdata/sshapp-backup/. /vol1/@appdata/sshapp/data/"
python tools/nas.py run "chown -R sshapp:sshapp /vol1/@appdata/sshapp/data && chmod 700 /vol1/@appdata/sshapp/data"
python tools/nas.py run "appcenter-cli start sshapp"
```

不要在未确认备份的情况下反复卸载或覆盖数据目录。

### 7.4 应用状态为 running，但网页打不开

依次检查：

```bash
python tools/nas.py run "ls -l /vol1/@appcenter/sshapp/app.sock"
python tools/nas.py run "tail -n 100 /vol1/@appdata/sshapp/app.log"
python tools/nas.py run "curl -v --unix-socket /vol1/@appcenter/sshapp/app.sock http://localhost/app/sshapp/api/health"
```

常见原因：

- Node.js 进程已退出，但 PID 文件残留。
- `app.sock` 未创建。
- 用户数据目录权限不正确。
- 网关入口配置 `/app/sshapp` 或 `app.sock` 不一致。

### 7.5 提示缺少 NAS 凭据

确认当前 shell 已设置：

```bash
echo "${NAS_PASSWORD:+password-set}"
echo "${NAS_KEY:+key-set}"
```

没有输出时，重新设置 `NAS_PASSWORD` 或 `NAS_KEY`。

## 8. 安全注意事项

- 真实 NAS 密码只通过环境变量或交互式输入提供，不写入仓库。
- 当前使用 `AutoAddPolicy` 接受未知 SSH 主机密钥，适合内网测试机；正式环境应预先配置和校验 known_hosts。
- 免签名 FPK 仅用于本地调试，不要对外分发。
- 部署前务必备份用户数据，尤其是 `master.key`、`secrets.enc`、主机配置、审计日志和快捷命令。
- `/vol1/@appdata/sshapp/data` 应保持属主 `sshapp:sshapp`、目录权限 `700`。
- 如果密码曾写入源码或 Git 历史，应视为已泄露并及时轮换。

## 9. 一次完整部署示例

以下命令不含真实密码，按提示输入即可：

```bash
cd /d/SSH

read -rsp "NAS password: " NAS_PASSWORD; echo
export NAS_PASSWORD
export MSYS_NO_PATHCONV=1

python tools/nas.py run "hostname"

cd /d/SSH/sshapp-src
npm install
npm test
cd /d/SSH

bash scripts/build-fpk.sh
bash scripts/deploy-fpk.sh

python tools/nas.py run "appcenter-cli status sshapp"
python tools/nas.py run "appcenter-cli list | grep -i sshapp"
python tools/nas.py run "tail -n 80 /vol1/@appdata/sshapp/app.log"
```

成功标准：

1. 构建脚本报告零 `.node` 文件，必需文件和 JSON 校验通过。
2. NAS 成功生成 `sshapp.fpk`。
3. 部署日志显示用户数据已备份。
4. 卸载、安装、恢复数据均成功。
5. `appcenter-cli status sshapp` 返回 `running`。
6. fnOS 桌面能打开“SSH 终端”，健康接口返回正常。
