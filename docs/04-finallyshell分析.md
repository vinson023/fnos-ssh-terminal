# Finallyshell 项目分析

> 分析对象：<https://github.com/TooonyChen/finallyshell>
> 分析方式：浅克隆 `main` 分支源码（`D:\SSH\reference\finallyshell`）+ 官方 README / docs / CI 配置 / 关键实现文件通读
> 代码基线：`module finallyshell`，`go 1.27.4`，298 个 `.go` 文件 / 95,866 行
> 撰写目的：为「飞牛 fnOS SSH Native 应用」做技术选型与架构对照（对应 `01-总体方案.md`）

---

## 一、一句话定位

**Finallyshell 是一个用 Go 写原生 GUI 的桌面 SSH 客户端，界面布局照抄 FinalShell（左上服务器监控 / 左下竖向会话列表 / 右侧终端 / 终端下方 SFTP 文件面板），终端内核换成了 Ghostty 的 `libghostty-vt`，不依赖 Java 和 Electron。**

它在同类产品里的差异点是三件事：

1. **原生**：单二进制，无 JVM / 无 Chromium，冷启动和内存占用是 FinalShell（Java）的降维打击。
2. **终端内核是"真"终端**：`libghostty-vt` 是 Ghostty 抽出来的 VT 解析器，比自研 VT 或 xterm.js 更接近真实终端行为（真彩色、复杂转义、重绘语义）。
3. **迁移友好**：内置 FinalShell / Xshell / SecureCRT / MobaXterm / `~/.ssh/config` / CSV / Excel 七路导入器，明显是冲着"把 FinalShell 用户接过来"设计的。

### 许可证：不是开源软件，这点必须先说清

`LICENSE` 是 **source-available**，双许可二选一：

- **PolyForm Noncommercial 1.0.0** —— 任何非商业用途，允许 fork / 修改 / 分享
- **PolyForm Internal Use 1.0.0** —— 你和你公司的内部业务使用，但不得分发

> Any other use, such as selling the software or a product built on it, needs a separate license from the licensor.

**对我们的直接影响**：不能把它的代码搬进 fnOS 应用对外分发。本文只做**架构思路借鉴**，不复用代码。我们的技术栈（`ssh2` / `ws` / `xterm` / `express`）全部是 MIT，无此约束。

---

## 二、核心功能与用途

按用户实际使用路径分组（功能项来自 README.zh-CN + `docs/zh-CN/features.md` + `internal/app` 文件清单交叉核对）：

### 2.1 连接与组织

| 能力 | 说明 |
|---|---|
| 主机树 | 文件夹组织，拖拽移动，按名称/地址/用户名/备注搜索，复制连接 |
| 软删除 | 删除进"显示已删除"，可恢复 |
| 快速连接 | 每个新标签页先列最近连接，可搜索 |
| 代理 | SOCKS5 / HTTP 代理 |
| 跳板机 | 等价 `ssh -J`，**跳板机自身可再走代理或再跳一层**（递归） |
| 端口转发 | `-L` 本地 / `-R` 远程 / `-D` 动态 SOCKS5，随会话启动，"隧道"页显示状态、连接数、流量 |
| 认证 | 密码、公钥（含 passphrase）、SSH Agent、keyboard-interactive |

### 2.2 终端

- 多标签 + **分屏**（左右 / 上下，任意嵌套）
- 会话标签竖排在左下，可滚动、可拖动排序
- **字符编码转换**：UTF-8 / GBK / GB18030 / Big5 / Shift_JIS / EUC-JP / EUC-KR（国内运维刚需，很多老设备还是 GBK）
- 快捷命令、命令栏、命令编辑器、自定义快捷键
- 字号 / 字体 / 配色 / 背景图 / 文件图标主题

### 2.3 文件管理（SFTP）

浏览、上传下载、在线编辑（含语法高亮，`fileeditor*.go` 三个文件）、改权限、软链接、归档/解压、文件搜索、排序、粘贴、快速删除。

### 2.4 服务器监控

- CPU / 内存 / 负载 / 网络 / 磁盘 / 进程 Top5
- 60 点环形历史曲线
- 右侧栏可切换"监控 / 连接 / 隧道 / 进程"等页签

### 2.5 网络诊断

`netstat` 实时连接表、`traceroute` 路径追踪（`network_trace.go`）、网卡列表与 IP 归属地（`ip2region`，`geo` 包）。

### 2.6 云同步

WebDAV / S3 / GitHub Gist 三种后端，端到端加密（详见 §5.7），支持多端合并。

### 2.7 工程化能力

- 中英双语（`locales/en.json` + `zh-Hans.json`，`go tool mygo generate` 生成 catalog）
- **自更新**：签名更新包 + 更新清单，后台每日检查
- 本地 shell（不连远程也能开一个本地终端）
- 五平台分发：macOS arm64/amd64（dmg）、Windows x64（exe/zip）、Linux amd64/arm64（deb/tar.gz）

---

## 三、技术栈与依赖

### 3.1 直接依赖（`go.mod`）

| 领域 | 依赖 | 版本 | 作用 / 备注 |
|---|---|---|---|
| 语言 | Go | 1.27.4 | 五平台交叉编译，`CGO_ENABLED=0` |
| GUI | `github.com/egoist/mygo` | v0.10.0 | 原生窗口、控件、`Secrets`（钥匙串）、`Updater` 插件、终端插件 |
| 终端内核 | `libghostty-vt`（经 mygo 终端插件） | 运行时下载 | **不走 cgo**，按平台取 `libghostty-vt-<os>-<arch>.{so,dylib,dll}` |
| SSH | `golang.org/x/crypto/ssh` | v0.58.0 | 连接、认证、channel、`SendRequest` keepalive |
| SFTP | `github.com/pkg/sftp` | v1.13.12 | 文件管理 |
| 字符编码 | `golang.org/x/text` | — | `encoding/{simplifiedchinese,traditionalchinese,japanese,korean,charmap}` + `transform` |
| IP 归属地 | `ip2region/binding/golang` | — | 离线 xdb 库 + 在线兜底 |
| 字体 | `github.com/tdewolff/font` | — | 字体解析/子集 |
| 图像 | `golang.org/x/image` | — | 背景图、图标 |
| 网络 | `golang.org/x/net` | — | 代理等 |

### 3.2 值得注意的选型判断

**① 用 MyGo 而不是 Fyne / Wails / Gio。**
MyGo 是相对小众的 Go 原生 UI 库（作者 egoist），但它把作者需要的东西都打包了：原生窗口、控件、**系统钥匙串**、**签名自更新**、**终端插件**。选它的收益是少写几万行胶水，代价是绑死上游节奏、生态小、招人难。

**② 终端不自己实现 VT，也不嵌 WebView 跑 xterm.js。**
这是整个项目最关键的架构决策，直接决定了"原生感"和"跨平台零 cgo"能同时成立：VT 逻辑在动态库里，Go 侧只做字节搬运。

**③ `CGO_ENABLED=0` 但加载动态库。**
CI 注释写得很清楚：

> Cross-built like windows/amd64: MyGo builds with CGO_ENABLED=0, so no arm64 C toolchain or runner is needed, and it fetches libghostty-vt-linux-arm64.so for it.

即：编译期纯 Go（交叉编译零成本），运行期 `dlopen` 原生库。**代价是离线/内网环境首次启动必须能访问 GitHub**——这对我们的 NAS 场景是硬伤（NAS 常常无外网）。

**④ 不用数据库，全 JSON 文件。**
`hosts.json` / `quickcommands.json` / `tunnels.json` / `shortcuts.json` / `updater.json` … 一设置一文件，无 SQLite。好处是无 cgo、易 diff、易云同步；代价是全量读写、无事务、并发写要自己加锁。

---

## 四、代码结构与模块划分

### 4.1 顶层结构

```
finallyshell/
├── main.go            程序入口、platform 结构（窗口/托盘/子窗口）
├── tray.go            托盘图标与菜单
├── keychain.go        系统钥匙串封装（mygo.Secrets）
├── updates.go         自更新接线（mygo updater/native）
├── mygo.json          应用元信息、打包、更新源与签名公钥
├── internal/          全部业务代码（13 个包）
├── locales/           en.json / zh-Hans.json + catalog_gen.go（生成物）
├── resources/         图标等打包资源
├── tools/             natives（预取动态库）/ release（发版）/ screenshots（截图）
├── docs/              en + zh-CN 双语文档 + 截图
├── site/              官网静态页
└── .github/workflows/ ci / build / release / preview / pages
```

### 4.2 包规模与职责

| 包 | 文件 | 行数 | 职责 | 测试文件 |
|---|---:|---:|---|---:|
| `internal/app` | 158 | 53,035 | **UI + 业务编排**：会话、分屏、终端、文件面板、监控面板、对话框、选项页、导入 UI、同步 UI | 76 |
| `internal/importer` | 15 | 6,075 | 七路连接导入器 | 6 |
| `internal/monitor` | 21 | 4,856 | 远端指标采集、进程、netstat、traceroute | 12 |
| `internal/config` | 23 | 4,007 | 配置模型与读写（hosts / keys / tunnels / shortcuts / history / proxy / background / localshell / quickcommands / sync） | 11 |
| `internal/remotefs` | 11 | 3,671 | SFTP 之上的文件操作语义（ops / move / archive / textfile / quickdelete） | 6 |
| `internal/sshx` | 11 | 2,977 | **SSH 连接层**：dial、认证、hostkey、keepalive、proxy、forward、agent | 5 |
| `internal/cloudsync` | 15 | 2,870 | 云同步：crypto / webdav / s3 / gist / merge | 8 |
| `internal/fileicons` | 10 | 2,163 | 文件类型图标主题（含 bundled 与生成器） | 1 |
| `internal/geo` | 7 | 1,504 | IP 归属地（xdb 离线 + 在线） | 2 |
| `internal/sshtest` | 2 | 698 | **进程内起一个假 SSH 服务器**，供集成测试用 | 0 |
| `internal/termenc` | 2 | 386 | 终端字符编码转换（GBK/Big5/SJIS…↔UTF-8） | 1 |
| `internal/widgets` | 2 | 295 | 通用小控件（nav 等） | 0 |
| `internal/icons` | 2 | 128 | 内嵌 SVG 图标集 | 0 |
| `locales/catalog_gen.go` | 1 | 10,347 | 生成的多语言 catalog | — |
| `tools/` | 9 | 1,719 | natives / release / screenshots | 2 |

**手写代码 ≈ 85,519 行，生成物 10,347 行（占 10.8%）。**

### 4.3 依赖方向（官方硬规则）

`docs/en/development.md` 明确写死：

> `app` uses every other package, `widgets` uses only `icons`, and the other packages do not depend on the UI or on each other.

即：

```
            ┌──────────────────────────────┐
            │        internal/app          │  ← 唯一允许 import UI 的包
            └──┬────┬────┬────┬────┬───┬───┘
               │    │    │    │    │   │
   ┌───────────┘    │    │    │    │   └──────────┐
   ▼                ▼    ▼    ▼    ▼              ▼
sshx   remotefs   monitor config cloudsync   importer  fileicons  geo  termenc
   │                │
   └────────────────┴──────────► config（最底层，谁都能用）
```

**除 `app` 外，没有任何包 import UI；除 `config` 外，包与包之间基本不互相依赖。** 这是一个干净的单向依赖图，无环。

### 4.4 `internal/app` 的组织方式

53k 行挤在一个包里，但**文件粒度切得很细**，一个文件一件事：

```
session.go        会话生命周期（SSH client + panes + sftp + tunnels + stats）
panes.go          分屏二叉树
terminal.go       终端渲染与输入
files*.go         文件面板（files / files_path / fileops / file_move / file_sort /
                  filepermissions / fileeditor / fileeditor_text / fileeditor_view / fileicons）
monitorparts.go   监控面板部件
conntree.go       连接树
options*.go       选项页（appearance / background / colors / commandbar / fileicons /
                  font / network / sync / updates）
import*.go        导入 UI（import_sources / import_table / 各来源测试）
tunnels.go / proxy.go / network*.go / processes.go / sysinfo.go / geo.go
dialogs.go / commandbar.go / quickcmds*.go / shortcuts*.go / cmdeditor.go
appearance.go / palette.go / bgimage.go / fullscreen.go / panelhide.go / paneltab.go
```

命名是**按领域前缀分组**（`file*` 22 个文件、`options*` 9 个、`import*` 8 个、`monitor*` 3 个），配合 `ls` 就能看出领域边界。这是"单包 + 前缀"对"多子包"的一次明确取舍：**牺牲封装，换取不用处理跨包可见性**。

---

## 五、关键实现逻辑与设计思路

以下 8 个机制最值得看，也是我们能直接借鉴的部分。

### 5.1 分屏：二叉树 + 同一连接多 channel

`internal/app/panes.go` 把分屏建模成二叉树：

- `paneTree`：叶子是 pane，内部节点记录 `splitDir`（`splitRight` / `splitDown`）与分割比例
- `paneDir`：`left` / `right` / `up` / `down`，用于按方向找邻居（快捷键跳 pane）

**关键设计**：每个新 pane 是**同一个 `ssh.Client` 上开的新 channel**，不重新登录。注释明确写：

> term retained during SSH reconnect, nil once disposed

即 **pane 的生命周期与 SSH 连接解耦**——断线重连时终端缓冲区保留，只有显式关闭 pane 才释放。这解决了一个很烦的体验问题：网络抖一下，分屏布局和历史输出不该消失。

### 5.2 主机密钥：TOFU + 变更即硬失败

`internal/sshx/sshx.go` 的 `hostKeyCallback` 是全项目安全意识最集中的地方：

```go
check, _ := knownhosts.New(path)          // ~/.ssh 之外的私有 known_hosts，0600
return func(hostname string, remote net.Addr, key ssh.PublicKey) error {
    err := check(hostname, remote, key)
    var keyErr *knownhosts.KeyError
    if err == nil || !errors.As(err, &keyErr) { return err }
    if len(keyErr.Want) > 0 {             // 已知但变了 → 直接拒，不给"仍然接受"
        return &HostKeyChangedError{Fingerprint: ssh.FingerprintSHA256(key), File: path}
    }
    // 首次连接（Want 为空）→ 问 UI
    q := &HostKeyQuestion{Host:…, Fingerprint:…, Answer: make(chan bool, 1)}
    opts.AskHostKey(q)
    select {
    case ok := <-q.Answer: if !ok { return ErrHostKeyRejected }
    case <-time.After(5 * time.Minute): return ErrHostKeyTimeout
    }
    // 接受后追加写 known_hosts（加锁）
}
```

三个细节值得记：

1. **key 变更时没有"继续"按钮**，只能手工改文件。安全上这是对的（防 MITM），可用性上是个坑（见 §7）。
2. **`Answer chan bool` 让连接 goroutine 阻塞等 UI 线程**——不需要把连接逻辑改写成状态机，代价是 goroutine 悬挂，靠 5 分钟超时兜底。
3. **`knownHostsMu` 只保护追加写**，读由 `knownhosts.New` 在启动时快照。多会话并发首次连同一台机时，可能写两行同样的记录（无害但脏）。

### 5.3 认证：密码双发 + 密钥二次询问

```go
if opts.Password != "" {
    methods = append(methods, ssh.Password(pw),
        ssh.KeyboardInteractive(func(_, _ string, questions []string, _ []bool) ([]string, error) { … }))
}
```

注释解释了原因：**很多服务器只开 keyboard-interactive，不开 password**。两个都发，兼容性最好。

公钥路径上，`ssh.ParsePrivateKey` 返回 `*ssh.PassphraseMissingError` 时，若没传 passphrase 就返回 `ErrNeedPassphrase` 给上层去弹窗，而不是静默失败——错误分类做得细（`ErrHostKeyRejected` / `ErrHostKeyTimeout` / `ErrNeedPassphrase` / `ErrNoAuth` / `HostKeyChangedError` / `KeyFileError`）。

### 5.4 凭据：只进系统钥匙串，不落盘

`keychain.go` 只有 30 行：

```go
var secrets = mygo.Secrets.Service("finallyshell")
```

注释里有一个很务实的决定：service 名用**应用名**而不是 MyGo 默认的 identifier，这样 `mygo dev`、`go run`、已安装版本**共享同一套凭据和 `hosts.json`**（因为 host ID 是钥匙串的 key）。开发时不用反复重录密码。

`hosts.json` 里只存 host ID 和连接参数，**密码/私钥 passphrase 一律在钥匙串**。这是桌面客户端的正确做法。

### 5.5 监控采样：单次往返 + 分隔符切分

`internal/monitor/monitor.go`：

```go
const sep = "---FINALLYSHELL---"
const statsScript = `export LC_ALL=C
cat /proc/uptime; echo ` + sep + `
cat /proc/loadavg; echo ` + sep + `
… /proc/stat … /proc/meminfo … /proc/net/dev … df -kP … ps -eo rss=,pcpu=,comm= --sort=-rss | head -5`
const scriptTimeout = 10 * time.Second
```

设计要点：

- **一次 exec 拿全部指标**，用 `sep` 切成 7 段。避免 7 次往返（在 200ms RTT 的链路上，这就是 1.4s vs 0.2s 的差别）。
- `export LC_ALL=C` 保证 `df` / `ps` 输出不被本地化（否则中文 locale 下解析全崩）。
- `scriptTimeout = 10s` 防 `df` 挂在 NFS 上把整个采样卡死。
- `df -kP` 用 POSIX 格式，字段稳定。
- 每轮**先发 `keepalive@openssh.com` 测 RTT**，顺带保活。
- 调用方 `session.go:245` 用 `2 * time.Second` 间隔，`HistoryLen = 60`（即 2 分钟窗口）。

### 5.6 配置写入：原子替换

`internal/config/hosts.go`：

```go
func writeFileAtomic(path string, data []byte) error {
    os.MkdirAll(filepath.Dir(path), 0o700)
    f, _ := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".*.tmp")
    tmp := f.Name(); f.Write(data); f.Close()
    return os.Rename(tmp, path)
}
```

同目录临时文件 + `rename`（同文件系统内 rename 是原子的）。目录 0700、文件 0600。

**但缺 `fsync`**——这是全项目我认为最值得提的一个缺陷，见 §7 P1-1。

### 5.7 云同步加密：Argon2id + AES-256-GCM + AAD 绑版本

`internal/cloudsync/crypto.go`：

```go
type Envelope struct {
    App, Format string
    KDF         string // "argon2id"
    Salt        []byte
    Time        uint32 // 3
    Memory      uint32 // 64 * 1024 (KiB)
    Lanes       uint8  // 4
    Cipher      string // "aes-256-gcm"
    Nonce, Data []byte
}
aad := []byte("finallyshell-sync/1")
```

- `t=3 / m=64MiB / p=4` 正好是 **RFC 9106 第二推荐参数**（第一推荐是 64MiB/t=3/p=4 的"内存受限"档），不是随手填的。
- `AAD = "finallyshell-sync/1"` 把**格式版本绑进认证标签**——以后改格式，旧密文不会被新代码错误解密（会认证失败而不是解出垃圾）。
- 参数（Time/Memory/Lanes）**跟着信封走**，不是硬编码在代码里，所以将来提升参数不会让旧数据解不开。

这是一个"教科书级正确"的加密信封设计，可以直接照搬到我们 `02-接口与数据模型.md` 的 `secrets.enc`。

### 5.8 线程模型：goroutine 只能通过 `App.post` 改状态

`CLAUDE.md` 的硬规则：

> Goroutines change app state only through `App.post`.

`main.go` 的 `Post(fn)` 把函数投递到 UI 线程执行，并在执行后**重绘所有窗口**。配合 MyGo 的 UI 线程约束，避免了 Go 里最常见的"跨 goroutine 改 UI 状态"数据竞争。

这条规则的可执行性强，因为它只有一句话、一个入口，code review 时一眼能查。

---

## 六、可维护性评估

### 6.1 做得好的（打分项）

| 维度 | 评价 | 证据 |
|---|---|---|
| **测试密度** | 优秀 | 133 个 `_test.go` / 298 个 `.go` = **44.6%**；`go test -race ./...` 是 CI 必过项 |
| **CI 闸门** | 优秀 | `gofmt -l .`（非零即失败）+ `go vet ./...` + `go tool mygo vet` + `go test -race ./...` 四道 |
| **技术债标记** | 优秀 | 全仓库 **0 处** `TODO` / `FIXME` / `XXX` / `HACK`——要么真没有，要么作者有"不留标记"的纪律 |
| **panic 使用** | 合理 | 仅 `fileicons/catalog.go`、`icons/icons.go`、`locales/catalog_gen.go` 的**初始化期**嵌入资源失败时 panic（fail fast，正确）；业务路径 0 处 |
| **unsafe 使用** | 极克制 | 全仓库 1 处，在 `monitor/shelldir_linux_test.go` 里做 PTY ioctl（测试代码，不污染生产） |
| **注释质量** | 优秀 | 大量解释**为什么**而非是什么。例：`authMethods` 上注释"Many servers only offer keyboard-interactive for passwords"；`updates.go` 上注释"Language 留空才能跟随 App.Locale 运行时切换" |
| **依赖方向** | 优秀 | 单向、无环、`app` 之外的包不碰 UI |
| **工程流程** | 优秀 | Conventional Commits + Conventional Branch、issue-driven（一 issue 一分支一 PR）、squash merge、双语文档强制同步、截图脚本化 |
| **集成测试** | 良好 | `internal/sshtest` 进程内假 SSH 服务器；`FINALLYSHELL_TEST_SSH=user:pass@host:port` 打真机 |
| **文档** | 良好 | `docs/en` + `docs/zh-CN` 的 features / configuration / development 三件套，标题顺序强制对齐 |

### 6.2 结构性风险

| 风险 | 严重度 | 说明 |
|---|---|---|
| **`internal/app` 53,035 行单包** | 高 | 占手写代码 **62%**。单包意味着：改任何一处都可能触发全包重编译；IDE 索引慢；新人无法建立心智模型；无法用包边界强制分层（比如"终端逻辑不许碰文件面板状态"只能靠自觉） |
| **生成物入库 10,347 行** | 中 | `locales/catalog_gen.go` 占代码量 10.8%，每次改文案都产生大 diff，review 噪声大，`git blame` 被污染 |
| **Bus factor = 1** | 高 | 作者单人维护。53k 行 + 小众 UI 库 + 自研动态库加载，交接成本极高 |
| **绑定 MyGo 上游** | 中 | 窗口、控件、钥匙串、更新、终端全在 MyGo 里。上游不维护 = 项目停摆；上游 breaking change = 大改 |
| **运行时下载动态库** | 中 | 首次启动需访问 GitHub。离线/内网/被墙环境直接不可用 |
| **无本地构建入口** | 中 | 没有 Makefile / Taskfile，构建逻辑散在 `.github/workflows/*.yml` + `mygo` 工具链里，本地复现要读 YAML |
| **命名靠约定不靠边界** | 低 | `files.go` / `fileops.go` / `file_move.go` / `file_sort.go` / `fileeditor.go` / `fileeditor_text.go` / `fileeditor_view.go`——7 个"文件面板"相关文件，定位靠 `ls` + 前缀记忆 |

---

## 七、潜在问题

按严重度排序，每条给出证据与影响面。

### P1-1 · `writeFileAtomic` 缺 `fsync`，掉电可能丢主机库

**证据**（`internal/config/hosts.go`）：

```go
f, _ := os.CreateTemp(dir, base+".*.tmp")
tmp := f.Name()
f.Write(data)
f.Close()              // ← 只 close，没有 f.Sync()
os.Rename(tmp, path)   // ← rename 后也没有 fsync 目录
```

**为什么是问题**：`rename` 的原子性只保证"要么旧文件、要么新文件"，**不保证新文件内容已经落盘**。POSIX 语义下，正确顺序是：

```
write → fsync(file) → rename → fsync(dir)
```

缺第一步，崩溃/断电后可能出现**长度为 0 的新文件**（元数据先落盘、数据块还在页缓存）；缺第二步，rename 本身可能丢失。ext4 的 `data=ordered` 会缓解但**不消除**这个窗口。

**影响面**：`hosts.json` 是唯一主机库，且是云同步的源。丢一次 = 用户所有主机配置归零（密码在钥匙串里，但 host 记录没了就对不上）。

**修复**：

```go
f.Write(data)
f.Sync()          // ← 补
f.Close()
os.Rename(tmp, path)
if d, err := os.Open(filepath.Dir(path)); err == nil {
    d.Sync()      // ← 补
    d.Close()
}
```

### P1-2 · 主机密钥变更无 UI 出口

**证据**：`len(keyErr.Want) > 0` 时直接 `return &HostKeyChangedError{...}`，上层只能展示错误，**没有"我确认服务器换过了，接受新指纹"的路径**。

**为什么是问题**：安全上正确（防 MITM），但现实中服务器重装、换机、容器重建都会换 host key。普通用户此时**完全卡死**，唯一出路是手工编辑 `known_hosts` 删掉那行——而 `known_hosts` 在应用私有目录里，用户根本不知道在哪。

**修复**：加一个显式的"指纹已变更"对话框，**并排展示旧指纹和新指纹**（SHA256），要求用户勾选"我确认这是预期的更换"才写入；同时在审计日志记一条 `hostkey_changed`。这与 OpenSSH 的 `StrictHostKeyChecking=ask` 语义一致，既不放水也不堵死。

### P2-1 · 监控脚本对目标机环境脆弱

**证据**：`statsScript` 硬依赖 `/proc/*`、`df -kP`、`ps -eo rss=,pcpu=,comm= --sort=-rss`。

**问题**：

- **非 Linux 目标机**（BSD / macOS / 部分 busybox 精简系统）没有 `/proc`，`ps -eo --sort` 也不通用 → 监控面板全空或报错
- **busybox `ps`** 不支持 `-eo rss=,pcpu=` 的组合
- **分隔符冲突**：`sep = "---FINALLYSHELL---"` 是固定字符串，如果某进程 `comm` 里恰好含这个串（或 `/proc/net/dev` 的接口名），切分会错位，整轮数据解析崩坏
- **`df` 挂死**：有 `10s` 超时兜底，但超时后这一轮所有指标一起丢（因为是一次往返）

**修复**：

- 首次连接做**能力探测**（试跑一次，失败则降级到纯 `/proc` 或纯 `ps`，或直接隐藏监控面板）
- 分隔符换成**每轮随机 nonce**（`sep` + 16 字节随机 hex），碰撞概率归零
- 把 `df` 单独拆出来，允许它超时而不影响 CPU/内存

### P2-2 · 采样与保活耦合，2s 一次是双倍开销

**证据**：`session.go:245` → `monitor.Run(ctx, client, 2*time.Second, …)`；`monitor.run` 每轮**先** `client.SendRequest("keepalive@openssh.com", true, nil)` 测 RTT，**再** exec 一次脚本。

**问题**：N 个打开的会话 = **每 2 秒 N×2 次 SSH 请求**。对低配 NAS / 软路由 / 慢链路目标是可观的固定开销，而且监控面板**不可见时也在采**（数据没人看）。

**修复**：保活拉长到 15–30s 独立跑；采样只在"监控面板可见 + 窗口有焦点"时进行；RTT 用保活那一轮的耗时复用，不必单独发。

### P2-3 · `HostKeyQuestion` 超时窗口太长

**证据**：`Answer: make(chan bool, 1)`，`select` 里 `time.After(5 * time.Minute)`。

**问题**：用户关掉对话框/切走/应用切后台时，连接 goroutine 要**悬挂 5 分钟**才释放。批量连接 20 台新机器时，最坏情况积累 20 个悬挂 goroutine 和 20 条未完成的 SSH 握手。

**修复**：`Answer` 改成 `chan HostKeyAnswer` 且带上 `context.Context`，UI 侧对话框关闭时主动 cancel；超时降到 60s。

### P2-4 · Gist 作为同步后端的安全语义容易被误解

**证据**：`internal/cloudsync/gist.go`。

**问题**：GitHub 的 "secret gist" **不是私密**，只是"不出现在列表里"，任何拿到 URL 的人都能读。内容虽然经过 §5.7 的加密信封保护，但**元数据泄露**（存在性、更新频率、大小变化），且强依赖 GitHub 可用性。

**修复**：文档明确写"secret gist 是 unlisted 而非 private"；UI 上把 Gist 标为"实验性"，默认推荐 WebDAV / S3（用户自控存储）。

### P3 · 其他

| 问题 | 说明 |
|---|---|
| 生成物入库 | `catalog_gen.go` 10.3k 行每次文案改动都全量 diff |
| 无本地 task runner | 新人跑通 `go test -race` 前要先读 `ci.yml` 才知道要 `go run ./tools/natives` |
| macOS 未公证 / Windows 未签名 | README 已承认，用户首次启动要 `xattr -dr` 或点"仍要运行" |
| 分发体积 | embed 了图标、字体、locales、截图，叠加动态库，安装包偏大 |
| `known_hosts` 并发追加 | `knownHostsMu` 只锁写，多会话并发首次连同一台机会写重复行（无害但脏） |

---

## 八、改进建议

按"投入产出比"排序，前 4 条都是小改动大收益。

| # | 建议 | 对应问题 | 工作量 |
|---|---|---|---|
| 1 | `writeFileAtomic` 补 `f.Sync()` + 目录 `fsync` | P1-1 | 5 行 |
| 2 | 主机密钥变更加"指纹对比 + 显式确认"对话框 | P1-2 | 1 天 |
| 3 | 分隔符改每轮随机 nonce；`df` 与 `/proc` 拆分超时 | P2-1 | 半天 |
| 4 | 保活（15–30s）与采样解耦；面板不可见时暂停采样 | P2-2 | 1 天 |
| 5 | `HostKeyQuestion` 加 context，超时降到 60s | P2-3 | 半天 |
| 6 | Gist 标为实验性，文档澄清 secret gist 非私密 | P2-4 | 文案 |
| 7 | 把 `internal/app` 按领域拆子包：先拆**无 UI 依赖**的纯逻辑（`terminal` 缓冲区、`files` 排序/搜索、`import` 解析），`app` 只留窗口与编排 | §6.2 结构风险 | 2–3 周，需分批 |
| 8 | 加 `Makefile` / `Taskfile`，把 CI 四道闸 + natives 预取固化成 `make check` / `make run` | §6.2 | 半天 |
| 9 | `catalog_gen.go` 加 `.gitattributes` 标 `linguist-generated`；或改 CI 校验不入库 | P3 | 半天 |
| 10 | 补"断电/崩溃恢复"测试：写一半杀进程，验证 `hosts.json` 可读 | P1-1 | 1 天 |
| 11 | 监控加能力探测 + 降级路径（BSD/busybox/无 `/proc`） | P2-1 | 2 天 |

**关于第 7 条要特别说明**：不建议一次性大重构。53k 行单包的最大问题不是"文件太多"，而是"没有边界"。可行的渐进路径是：

1. 先抽**纯函数层**（不依赖 `*App`、不碰 UI 的）：`internal/app/sortfiles`、`internal/app/searchfiles`、`internal/app/vtbuf`
2. 再抽**状态机层**（会话生命周期、重连）：`internal/session`
3. 最后才是 UI 层拆分——而这一层收益最低、风险最高，可以不动

---

## 九、对 fnOS SSH 应用的借鉴结论

我们的模型和 Finallyshell **是互补的一半**：

- Finallyshell = **桌面客户端直连**（浏览器/窗口 → 目标机）
- 我们的方案 = **NAS 唯一出口**（浏览器 → NAS → 目标机）

所以：**它的 `internal/sshx` + `internal/remotefs` + `internal/monitor` 正好是我们后端要做的事；它的 `internal/app`（UI）我们完全用不上，因为我们的 UI 在浏览器里。**

| # | 借鉴点 | Finallyshell 做法 | 我们的取舍（写进 `01` / `02` / `03`） |
|---|---|---|---|
| 1 | 主机密钥校验 | TOFU + 私有 `known_hosts`（0600）；**变更硬失败** | **采纳**，且必须做在**服务端**（浏览器不直连）。补 P1-2 的显式确认对话框 —— 已在 `02` 的 `known_hosts.json` 设计里 |
| 2 | 凭据存储 | 系统钥匙串（`mygo.Secrets`），`hosts.json` 只存 ID | **不能照搬**：NAS 无桌面 keyring。改用 **AES-256-GCM + `master.key` 0600**，信封参数直接照抄 §5.7（Argon2id t=3/m=64MiB/p=4 + AAD 绑版本） |
| 3 | 分屏 | 二叉树 `paneTree`；**同一 `ssh.Client` 多 channel**，不重新登录 | **采纳**。一个 WS 会话内多 pane，复用同一个 `ssh2.Client`；pane 生命周期与连接解耦（断线重连保留输出） |
| 4 | 监控采样 | 单次往返 + 分隔符切 7 段 + `LC_ALL=C` + `df -kP` + 10s 超时 | **采纳**，但改两处：分隔符用**随机 nonce**；加**能力探测与降级**（NAS 常连老设备/嵌入式） |
| 5 | 配置原子写 | temp + rename，目录 0700 / 文件 0600 | **采纳并补 `fsync`** —— 这是它的缺陷，不要一起抄 |
| 6 | 编码转换 | 在字节流进 VT **之前**用 `x/text` transform 转 UTF-8 | **采纳**：`xterm.js` 也只吃 UTF-8，服务端在写 WS 前转（或让远端 `LANG=C.UTF-8`，两条路都留） |
| 7 | 导入器结构 | 一来源一 parser + 统一中间表（`table.go` / `xlsx.go`） | **采纳**为 M4 之后的扩展点：先支持手动录入，后续加 FinalShell / Xshell / `~/.ssh/config` 导入 |
| 8 | 依赖方向 | `app` → 所有；`widgets` → `icons`；其余互不依赖、不碰 UI | **采纳为硬规则**：`backend` 不 import `frontend`，`shared` 无副作用、不碰 DOM / 不碰 `fs` |
| 9 | 线程模型 | goroutine 只通过 `App.post` 改状态 | **对等做法**：Node 侧所有会话状态改动集中在 `SessionManager`，禁止 handler 里直接改共享 Map |
| 10 | 许可证 | source-available（PolyForm 双许可），商用需授权 | **不复制其代码**。我们全栈 MIT 依赖（`ssh2` / `ws` / `xterm` / `express`），可自由分发 |

### 三条要避开的坑（直接来自本文 §7）

1. **不要用 `node-pty`**：Finallyshell 用 `libghostty-vt` 解决 VT，我们用**远端 PTY** 解决 PTY —— 目标机上本来就有 `bash`，没必要在 NAS 上编译原生模块。这正好落在我们"零原生依赖、`platform=all` 双架构"的红线上。
2. **不要运行时下载二进制**：Finallyshell 的 `libghostty-vt` 靠 GitHub 下载，内网 NAS 直接死。我们的 fpk 必须**自包含**，`install_dep_apps=nodejs_v22` 之外不拉任何东西。
3. **不要省 `fsync`**：`hosts.json` / `secrets.enc` / `known_hosts.json` 三个文件都是"丢了就完蛋"的，写入路径必须 `write → fsync → rename → fsync(dir)`。

---

## 十、一句话总结

**Finallyshell 是一个工程质量明显高于平均水平、但结构风险集中在一个 53k 行大包上的单人项目。**它的 SSH 层、加密信封、监控采样、分屏模型这四块设计成熟，可以直接借鉴思路；它的 UI 层和运行时动态库加载方式与我们的 NAS 场景不兼容，不必参考；它的 `writeFileAtomic` 缺 `fsync` 和主机密钥变更无出口是两个真实缺陷，我们不要跟着犯。

许可证是 source-available 而非开源，**只学架构，不搬代码**。
