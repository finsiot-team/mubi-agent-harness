# Harness 开发、打包与服务器运行

[English](README.md) | 中文

本地在源码目录使用 `deploy/dev.sh` 开发；服务器运行按目标平台构建的安装包，通过 `deploy/start.sh` 后台启动并注册开机自启。定制启动、打包和服务管理都集中在 `deploy`，Harness 其它源码保持上游实现。

运行包提供 Harness Web 和随包 Node.js、pnpm，不包含 Mubi 业务插件、源码仓库或用户数据。MubiAgent、摄像头记忆 skill（技能）和 MCP 由插件市场中的 `@mubi-agent-plugins/edge-memory-mcp@0.1.1` 提供，安装后由 Harness 管理 MCP stdio 子进程，并连接现有 Edge；MCP 无需单独部署服务或数据库。

## 本地源码开发

开发机安装项目要求的 Node.js 和 pnpm，在 `mubi-agent-harness` 源码根目录准备依赖：

```bash
pnpm install --frozen-lockfile
```

然后选择一种启动方式，`--host` 填本机实际网卡 IP；仅本机访问时使用 `127.0.0.1`：

```bash
# 先构建，再启动前台开发监听
bash deploy/dev.sh --host 127.0.0.1 --port 13080

# 已有完整构建时，跳过首次构建
bash deploy/dev.sh --skip-build --host 127.0.0.1 --port 13080
```

`dev.sh` 使用官方 `dev:web`，监听前端产物变化。进程在前台运行，Ctrl+C 停止；本地开发不安装系统服务。开发监听期间不要同时执行其他构建命令，以免并发写入相同产物。后端与插件变动按各自要求构建或重启。

开发入口在构建前检查显式指定的 IP 和端口，遇到占用立即提示。可用 `lsof -nP -iTCP:13080 -sTCP:LISTEN` 查看占用者，再在原启动终端按 Ctrl+C 停止。同一 `DSH_HOME` 的 Bot 也只能由一个 Host 写入，不能只换端口重复启动同一数据目录，不要删除 Bot 锁或数据文件。开发入口仅在当前进程中调整工具路径，使监听器使用项目安装的 TypeScript，不修改全局依赖或 shell 配置。

开发入口不再强制注入 `deploy/presets`、本地 skill 或相邻插件仓库的 MCP。需要 MubiAgent 时，按下文在本机 Web 的插件市场安装；默认开发数据仍位于 `deploy/data`。

## 构建目标平台运行包

在构建机的 Harness 源码根目录选择目标平台：

```bash
# Apple Silicon Mac，包括 M 系列芯片
bash deploy/package.sh --target darwin-arm64

# Linux x64
bash deploy/package.sh --target linux-x64
```

`darwin-arm64` 面向 Apple Silicon macOS；`linux-x64` 面向 x86_64 Linux，要求 glibc `>=2.36`，不支持 musl/Alpine。Mac 上构建 Linux 包使用 Docker 的 `linux/amd64` 环境，构建前需确保 Docker 可用。目标平台的原生模块和随包 Node 必须一致，不能把 macOS 构建结果用于 Linux。

Linux 的默认受限 Shell 工具使用系统 `bubblewrap`，部署主机需安装并允许它创建用户命名空间；例如 Debian 12 可由管理员执行 `sudo apt-get install bubblewrap`。网页与 Edge MCP 查询本身不依赖这个工具。运行包附带 Office 运行组件，启动脚本按包内路径设置 `DSH_OFFICE_SIDECAR`。

Linux 的 Office 转换还需要系统字体。最小服务器没有字体时会明确报告不可用；可由管理员安装 `fonts-dejavu-core` 和 `fonts-noto-cjk`，分别提供常用西文和中文字体。Debian 12 可执行 `sudo apt-get install fonts-dejavu-core fonts-noto-cjk`。无需在服务器安装 Node.js、pnpm、LibreOffice 或编译工具。

版本来自本次 Harness 源码版本，产物位于 `deploy/releases/`：

```text
mubi-agent-harness-<version>-darwin-arm64.tar.gz
mubi-agent-harness-<version>-linux-x64.tar.gz
```

每个压缩包同时生成同名 `.tar.gz.sha256` 校验文件。每次选择一个目标即可，按服务器平台上传对应的 `tar.gz`。运行包根目录包含：

```text
runtime/    Harness 编译产物与运行依赖
bin/        随包 Node.js、pnpm 等运行入口
deploy/     启动、服务管理、配置示例与部署说明
```

源码、Mubi 业务插件、开发机的 `DSH_HOME`、密钥和会话不进入运行包。服务器从运行包启动，不需要安装开发工具链或执行源码依赖安装、构建；业务插件在该服务器的 Harness 插件市场单独安装。

构建器在独立源码副本中补齐嵌套插件图标的打包规则。部分官方实验性插件位于 `@deepseek-ai/dsh/node_modules`，仅匹配顶层 `dsh-*` 的旧规则会遗漏 `icon.svg`，导致插件页出现 `/snapshot/.../icon.svg` 的 `ENOENT` 包元信息错误。修复只调整编译副本的资源收集规则，保留开发仓库的上游源码；插件说明文档、语言文件和配置继续按官方递归规则收集。上游资产定义变化时构建会明确报错，要求重新核对。

编译副本还修正 pkg SEA 虚拟文件系统的 `realpath`：普通内置文件只登记在 SEA 清单里，原实现却到仅含目录的内存树查找，导致文件可以读取、图标可以显示，但插件详情仍显示无说明。构建时对主线程和 Worker 引导代码补齐清单路径校验，保留真实缺失和符号链接循环错误；通过原子替换写入构建副本，避免修改 pnpm 共享依赖文件。

自定义插件索引在 Worker 线程中读取源。官方代码以 `file:` URL 启动线程，原 pkg 仅为字符串路径加载内置虚拟文件系统，导致添加索引时报告 `worker.cjs` 无法找到。构建副本会先规范化合法文件 URL，再复用 pkg 原有 Worker 启动流程；线程数据和传输列表保持传递，普通外部文件和其它 URL 继续按原规则处理。

生成压缩包前会从真实编译产物启动隔离 Web 实例，检查首页资源、所有内置插件元信息、12 个实验性插件图标及 24 份中英文说明。还会通过真实插件市场 API 读取本机测试索引，验证 Worker 解析、分页、缓存及损坏 JSON 的错误报告；此检查不安装测试插件。任一检查失败都会中止打包，避免只检查首页正常却遗漏插件页面错误。

遇到这类图标缺失，应重新构建对应平台运行包并按升级流程替换编译产物，再重启 Harness。`/snapshot` 是可执行文件内的虚拟目录，不能通过在服务器上创建同名目录或重新安装业务插件来补齐。

macOS 后台服务读取局域网插件源时，如果终端 `curl` 能访问同一地址、Harness 却返回 `connect EHOSTUNREACH`，还需检查该服务的本地网络权限。在服务器桌面的“本地网络”授权弹窗中允许 `deepseek-harnes`（运行包进程），或到“系统设置 → 隐私与安全性 → 本地网络”开启对应条目，然后在插件发现页重试。系统日志中的 `Local network preference not yet set, prompting` 表示该进程仍等待用户授权；SSH 中的成功请求不能证明后台服务已获授权。

## 服务器首次运行

将对应平台的 `tar.gz` 上传到服务器，核对 SHA-256 后解压，进入包含 `runtime`、`bin`、`deploy` 的安装目录。以普通部署用户运行：

```bash
bash deploy/start.sh --port 13080
```

首次也可以直接执行 `bash deploy/start.sh`，端口默认 `13080`。脚本识别默认路由对应网卡的 IPv4，注册后台服务和开机自启，成功后返回终端；关闭 SSH 或终端不影响服务。服务以当前普通用户运行，不要对整条启动命令使用 `sudo`。系统服务注册和管理需要管理员权限时，脚本会提示认证。

macOS 使用系统 LaunchDaemon `/Library/LaunchDaemons/com.mubi.agent-harness.plist`；Linux 使用 systemd 系统单元 `/etc/systemd/system/mubi-agent-harness.service`，目标主机必须运行 systemd。macOS 无需登录桌面即可由系统启动服务；启用 FileVault 时仍需先解锁启动磁盘。后台服务入口只用于运行包，本地源码继续使用 `dev.sh`。

自动选址只读取本机路由和网卡信息，不请求公网 IP 服务。无默认路由、同优先级多个出口，或选中网卡有多个可用 IPv4 时，会给出原因并要求手动指定。需要指定监听地址时：

```bash
bash deploy/start.sh --host 192.168.1.30 --port 13080
```

将示例 IP 换成目标主机实际地址；官方 `--host` 不接受 `0.0.0.0` 或 `::`。局域网部署使用固定 IP 或 DHCP 地址保留。启动参数、解析出的地址和路径保存在 `deploy/.service/config.json`，以后无参数启动或系统开机都复用这些值。

重新传入 Web 参数会整体替换上次参数：省略 `--host` 重新识别 IP，省略 `--port` 使用 `13080`。服务器 IP 改变后，重新执行 `bash deploy/start.sh --port 13080`，并一并提供需要保留的反向代理等参数。

局域网地址可能变化时，开启持久自动选址：

```bash
bash deploy/start.sh --auto-host --port 13080 --trusted-host mac-hostname.local
```

将示例 `.local` 名称替换为客户端可解析的实际 Mac 名称。`--auto-host` 与 `--host` 互斥。服务保存选址模式而非当次 IP，每次启动读取默认路由网卡的 IPv4；运行中地址变化会重启监听，正在执行的请求可能中断。开机时网络未就绪，由服务管理器重试。同机 Edge 的 Agent URL 保留 `host.docker.internal`，监控墙随当前页面的主机名访问。

日志会给出含登录 token 的链接。运行包从 `DSH_HOME/.credentials.yaml` 中的持久认证密钥派生该 token；保留同一 `DSH_HOME`、主机和端口时，服务重启后链接保持可用。每个浏览器首次登录后会获得有效期为 30 天的 cookie，日常访问和服务重启不需要重新粘贴链接。更换或移除认证密钥后，应从新的启动日志获取链接并重新登录。该链接属于凭据，不要公开或粘贴到聊天。模型与账号在 Harness 原生页面配置。

## 从插件市场安装 MubiAgent

本地开发和服务器运行采用相同的市场安装方式：

1. 打开 **插件 → 实验性插件**，启用原生 **自定义插件索引**，进入 **发现**。
2. 点击 **添加索引源**，填写 Harness 服务端可达的 Mubi Server 索引地址，例如 `https://server.example.com/api/agent-plugin-source/index.json`。使用 Server 页面复制出的实际地址；`localhost` 只适用于服务确实同机的情况。
3. 在该索引中找到 `@mubi-agent-plugins/edge-memory-mcp`，选择兼容的 `0.1.1` 版本并确认安装。
4. 按下一节配置 Edge 地址和查询 Key，重启 Harness，刷新浏览器并新建 `MubiAgent` 会话。

`edge-memory-mcp@0.1.1` 的包中包含原生 `MubiAgent` 预设、`camera-memory` skill、工具限制和只读 stdio MCP。安装后无需手动填写开发机文件路径，也无需上传相邻 `mubi-agent-plugins` 源码目录。

当前 Server 市场尚未发布 `0.1.1`。发布负责人需先将构建好的 `mubi-agent-plugins-edge-memory-mcp-0.1.1.tgz` 上传到 Server 后台插件管理并发布，确保它出现在实际索引中。只有本地构建产物，不等于市场已经可安装；此文档不表示该版本已经发布。

需要在运行包中使用官方 CLI（命令行界面）管理 Profile 时，通过 [dsh.sh](dsh.sh) 调用。`plugin` 必须位于 `--profile` 之前，后面才是转发给 pnpm 的操作，例如：

```bash
# 查看 Web Profile 的已安装依赖
bash deploy/dsh.sh plugin --profile web list --depth 0
```

安装业务插件优先使用上面的市场入口，插件安装来源、版本和兼容性以该索引及原生确认页面为准。

## Edge 查询配置

模型和 Edge 查询配置由官方 CLI 从 `DSH_HOME/.env` 读取，默认是安装目录内的 `deploy/data/.env`。参考 [.env.example](.env.example) 的分组填写 Edge 查询配置：

```dotenv
MUBI_EDGE_CAMERA_MEMORY_BASE_URL=http://192.168.1.40:9340
MUBI_EDGE_CAMERA_MEMORY_QUERY_KEY=
```

把 IP 换成 Harness 主机可达的 Edge API 地址；`http://127.0.0.1:9340` 仅用于 Edge 与 Harness 同机。查询 Key 必须与目标 Edge 的 `EAVA_CAMERA_MEMORY_QUERY_KEY` 一致，由管理员填写，不能放在 YAML、skill、启动命令、聊天或版本库中。已有 `.env` 时只补充相应变量，保留模型、代理和其它配置。

运行包使用随包 Node.js 和 pnpm，MCP 路径由安装的插件包解析，不再配置 `HARNESS_SOURCE_DIR` 或 `MUBI_EDGE_MEMORY_MCP_CLI`。需要将持久数据放到独立位置时，在首次启动命令环境中设置绝对路径，例如 `DSH_HOME=/srv/mubi-harness-data bash deploy/start.sh --port 13080`；不要只把 `DSH_HOME` 写入 `.env`，因为定位该文件前已经需要它。

MCP 由 Harness 作为 stdio 子进程启动，查询现有 Edge API，不监听额外 HTTP 端口。配置缺失、鉴权失败或连接超时会报告真实原因，不切换到模拟数据。“今天摄像头发生了什么”使用结构化查询，具体相似场景才使用语义搜索；实际工具定义与 skill 以市场安装的版本为准。

## 服务器服务管理

在运行包的安装根目录执行：

```bash
# 查看服务和监听状态
bash deploy/service.sh status

# 重启，复用保存的配置
bash deploy/service.sh restart

# 停止当前运行，保留下次开机自启
bash deploy/service.sh stop

# 停止并关闭开机自启
bash deploy/service.sh disable

# 启动，并恢复开机自启
bash deploy/start.sh
```

标准输出和错误分别写入 `DSH_HOME/logs/harness-web.stdout.log` 和 `DSH_HOME/logs/harness-web.stderr.log`。日志仅供部署管理员查看，可能含首次登录链接。

需要在服务器前台诊断时，先停止后台服务，再运行 [run.sh](run.sh)；Ctrl+C 结束前台进程，完成后用 `start.sh` 恢复后台服务：

```bash
bash deploy/service.sh stop
bash deploy/run.sh --host 192.168.1.30 --port 13080
```

## 可选 Nginx 入口

直连局域网无需 Nginx。需要反向代理时，以回环地址监听，并填写实际公开域名：

```bash
bash deploy/start.sh \
  --host 127.0.0.1 --port 13080 \
  --public-url https://harness.example.com/ \
  --trusted-host harness.example.com
```

[nginx.conf.example](nginx.conf.example) 是根路径代理示例，按实际地址调整后执行 `nginx -t`；HTTPS 还需配置证书。保留正确的 Host、WebSocket 转发及公开地址前缀。运行包不安装或启动 Nginx。

## 升级、迁移与共享数据

运行包升级先执行 `bash deploy/service.sh stop`，备份完整 `DSH_HOME` 和 `deploy/.service`，将同平台新包解压到临时目录，再原位替换安装目录的 `runtime`、`bin` 及 `deploy` 启动文件。保留现有 `deploy/data`、自定义 `DSH_HOME`、`deploy/.service` 和 `.env`，不要整目录覆盖或清空它们。完成后执行 `bash deploy/start.sh`，检查服务、浏览器登录及业务查询。业务插件通过市场独立更新，安装新 Harness 运行包不会替代插件升级。

旧开发入口曾通过 `--patch` 加载带开发机文件 URL 的 MubiAgent 配置。更新启动脚本后不再注入这些覆盖层；通过市场安装 `edge-memory-mcp@0.1.1`，完成配置并重启，刷新浏览器后新建会话使用包内预设。不要通过删除用户数据或重写历史会话来清理旧文件 URL。

系统服务记录绝对安装路径。搬迁前停用旧服务；搬迁后由管理员移除旧系统服务定义，备份移出旧 `deploy/.service` 配置，再以新的安装目录、保留的数据路径和完整参数重新注册。脚本拒绝覆盖属于其他目录的同名服务。

所有访问者共享聊天、工作区、插件和设置，并使用同一个 owner 身份。多个浏览器可操作不同聊天；同一聊天只能有一个正在写入的 agent（智能体）。当前入口没有独立用户账号或按人隔离数据。用户选择的业务工作区还有独立路径，应单独保留其文件。

工作区根部旧 `harness-web` 入口已删除；本地开发与服务器运行统一使用 `deploy` 下对应命令。旧会话的 `cwd` 不再兼容旧路径，请在当前工作区新建会话。

服务注册、端口响应或页面可访问，不代表模型和 Edge 查询已联通。首次部署需分别验证平台包启动、市场插件安装、模型调用与实际记忆查询；开机自启是否通过整机重启验收，以目标主机的实际结果为准。
