# Harness development, packaging and server operation

English | [中文](README.zh.md)

Use `deploy/dev.sh` in the source directory for local development. Servers run a package built for their target platform; `deploy/start.sh` starts it in the background and registers it to start at boot. Custom launch, packaging and service management live in `deploy`; the rest of the Harness source retains the upstream implementation.

The runtime package provides Harness Web and bundled Node.js and pnpm. It contains no Mubi business plugins, source repository or user data. The plugin market's `@mubi-agent-plugins/edge-memory-mcp@0.1.1` provides MubiAgent, the camera-memory skill and MCP. Once installed, Harness manages the MCP stdio child process, which connects to an existing Edge; MCP needs no separately deployed service or database.

## Local source development

Install the project's required Node.js and pnpm on the development machine, then prepare dependencies at the `mubi-agent-harness` source root:

```bash
pnpm install --frozen-lockfile
```

Choose a launch mode below. Set `--host` to an actual local interface IP, or use `127.0.0.1` for access from this machine only:

```bash
# 先构建，再启动前台开发监听
bash deploy/dev.sh --host 127.0.0.1 --port 13080

# 已有完整构建时，跳过首次构建
bash deploy/dev.sh --skip-build --host 127.0.0.1 --port 13080
```

`dev.sh` uses the official `dev:web` command to watch frontend build outputs. The process runs in the foreground; Ctrl+C stops it. Local development installs no system service. Do not run other builds while the development watcher is running, because they can write the same outputs concurrently. Build or restart after backend and plugin changes as their requirements specify.

The development entry checks an explicitly supplied IP and port before building and immediately reports an occupied address. Use `lsof -nP -iTCP:13080 -sTCP:LISTEN` to identify its owner, then press Ctrl+C in the terminal that started it. Only one Host may write a Bot in the same `DSH_HOME`; changing ports does not permit another process to use the same data directory. Do not delete Bot locks or data files. The entry adjusts tool paths only in the current process so the watcher uses the project's installed TypeScript; it changes no global dependencies or shell configuration.

The development entry does not force-inject `deploy/presets`, local skills or MCP from an adjacent plugin repository. To use MubiAgent, install it through the local Web plugin market as described below. Development data defaults to `deploy/data`.

## Build a target-platform runtime package

Select the target platform at the Harness source root on the build machine:

```bash
# Apple Silicon Mac，包括 M 系列芯片
bash deploy/package.sh --target darwin-arm64

# Linux x64
bash deploy/package.sh --target linux-x64
```

`darwin-arm64` targets Apple Silicon macOS. `linux-x64` targets x86_64 Linux, requires glibc `>=2.36`, and does not support musl/Alpine. Building a Linux package on a Mac uses Docker's `linux/amd64` environment; ensure Docker is available first. Native modules and bundled Node must match the target platform; a macOS build cannot run on Linux.

The default restricted Shell tool on Linux uses system `bubblewrap`. The deployment host must have it installed and permit user namespace creation; on Debian 12, for example, an administrator can run `sudo apt-get install bubblewrap`. The Web interface and Edge MCP queries themselves do not depend on this tool. The runtime package includes the Office runtime components; launch scripts set `DSH_OFFICE_SIDECAR` to their packaged path.

Office conversion on Linux also needs system fonts. A minimal server without fonts explicitly reports unavailability. An administrator can install `fonts-dejavu-core` and `fonts-noto-cjk` for common Western and Chinese fonts respectively; on Debian 12, run `sudo apt-get install fonts-dejavu-core fonts-noto-cjk`. The server does not need Node.js, pnpm, LibreOffice or compilation tools installed separately.

The version comes from the current Harness source version. Outputs go to `deploy/releases/`:

```text
mubi-agent-harness-<version>-darwin-arm64.tar.gz
mubi-agent-harness-<version>-linux-x64.tar.gz
```

A matching `.tar.gz.sha256` checksum file is generated for each archive. Select one target per build and upload the `tar.gz` matching the server platform. The runtime package root contains:

```text
runtime/    Harness 编译产物与运行依赖
bin/        随包 Node.js、pnpm 等运行入口
deploy/     启动、服务管理、配置示例与部署说明
```

Source code, Mubi business plugins, the development machine's `DSH_HOME`, secrets and sessions are excluded. The server starts from the runtime package and needs no development toolchain, source dependency installation or build. Install business plugins separately through that server's Harness plugin market.

The builder completes packaging rules for nested plugin icons in a separate source copy. Some official experimental plugins live under `@deepseek-ai/dsh/node_modules`; the old rule matching only top-level `dsh-*` packages misses `icon.svg`, producing `/snapshot/.../icon.svg` `ENOENT` package-metadata errors on plugin pages. The fix changes only asset collection in the build copy and preserves upstream source in the development repository. Plugin documentation, locale files and configuration still use the official recursive collection rules. A changed upstream asset definition explicitly fails the build and requires review.

The build copy also corrects `realpath` in the pkg SEA virtual filesystem. Ordinary embedded files are recorded only in the SEA manifest, but the original implementation looks in an in-memory tree containing directories only. Files can therefore be read and icons displayed while plugin details still report no documentation. The build adds manifest-path validation to the main-thread and Worker bootstrap code, preserving genuine missing-file and symlink-loop errors. Atomic replacement writes the build copy without modifying pnpm's shared dependency files.

Custom plugin indexes read their sources in a Worker thread. Official code starts the thread with a `file:` URL, whereas the original pkg loads its embedded virtual filesystem only for string paths, making index addition report that `worker.cjs` cannot be found. The build copy normalizes valid file URLs before using pkg's existing Worker startup. Thread data and transfer lists remain forwarded; ordinary external files and other URLs retain their original handling.

Before creating the archive, the builder starts an isolated Web instance from the actual compiled output. It checks homepage assets, metadata for all built-in plugins, 12 experimental plugin icons and 24 English and Chinese documentation files. It also reads a local test index through the real plugin-market API to verify Worker parsing, pagination, caching and error reporting for malformed JSON; this check installs no test plugins. Any failed check stops packaging, so a working homepage alone cannot conceal plugin-page errors.

For these missing-icon errors, rebuild the runtime package for the target platform, replace compiled outputs through the upgrade procedure and restart Harness. `/snapshot` is a virtual directory inside the executable; creating a matching server directory or reinstalling business plugins cannot repair it.

When a macOS background service reads a LAN plugin source, terminal `curl` may reach the same address while Harness reports `connect EHOSTUNREACH`. Check the service's Local Network permission. Allow `deepseek-harnes` (the runtime-package process) in the server desktop's Local Network prompt, or enable its entry in System Settings → Privacy & Security → Local Network, then retry on the plugin discovery page. The system log message `Local network preference not yet set, prompting` means the process still awaits authorization; a successful SSH request does not establish background-service authorization.

## First server run

Upload the platform's `tar.gz` to the server, verify SHA-256, extract it and enter the installation directory containing `runtime`, `bin` and `deploy`. Run as the ordinary deployment user:

```bash
bash deploy/start.sh --port 13080
```

You can also run `bash deploy/start.sh` without arguments on the first run; the port defaults to `13080`. The script detects the IPv4 address of the default-route interface, registers the background service and boot startup, then returns to the terminal on success. Closing SSH or the terminal does not stop the service. It runs as the current ordinary user; do not apply `sudo` to the whole start command. The script prompts for authentication when system-service registration or management needs administrator permissions.

macOS uses the system LaunchDaemon `/Library/LaunchDaemons/com.mubi.agent-harness.plist`. Linux uses the systemd system unit `/etc/systemd/system/mubi-agent-harness.service` and requires a host running systemd. macOS can start the service without desktop login; with FileVault enabled, the startup disk must first be unlocked. The background-service entry is only for runtime packages; local source development uses `dev.sh`.

Automatic address selection reads only local routes and interfaces; it requests no public-IP service. No default route, multiple equal-priority routes or multiple usable IPv4 addresses on the chosen interface produce an explanation and require an explicit address. To specify the listening address:

```bash
bash deploy/start.sh --host 192.168.1.30 --port 13080
```

Replace the example IP with the target host's actual address; the official `--host` option accepts neither `0.0.0.0` nor `::`. Use a fixed IP or DHCP reservation for LAN deployments. Launch arguments, the resolved address and paths are saved in `deploy/.service/config.json`; subsequent launches without arguments and system boot reuse them.

Supplying Web arguments again replaces the entire previous argument set: omitting `--host` detects the IP again, and omitting `--port` uses `13080`. After a server IP change, rerun `bash deploy/start.sh --port 13080` and include any reverse-proxy or other arguments you need to retain.

For a DHCP address that can change, enable persistent automatic binding:

```bash
bash deploy/start.sh --auto-host --port 13080 --trusted-host mac-hostname.local
```

Use the Mac's actual Bonjour name if clients can resolve it. `--auto-host` cannot be combined with `--host`. It saves the mode instead of the current address, detects the default-route IPv4 on each launch, and restarts the listener if the address changes while running. Active requests can be interrupted during rebinding. If the network is not ready at boot, the service manager retries. For Edge and Harness on the same Mac, retain `host.docker.internal` in the Edge Agent URL so the browser follows the Edge page hostname.

Logs provide a link containing a login token. The runtime package derives this token from the persistent authentication secret in `DSH_HOME/.credentials.yaml`; with the same `DSH_HOME`, host and port, the link remains usable after service restarts. Each browser receives a 30-day cookie on first login, so routine access and service restarts do not require pasting the link again. After replacing or removing the secret, obtain a link from the new startup logs and log in again. This link is a credential; do not publish it or paste it into chat. Configure models and accounts in Harness's native pages.

## Install MubiAgent from the plugin market

Local development and server operation use the same market installation procedure:

1. Open **Plugins → Experimental plugins**, enable the native **Custom plugin index** and open **Discover**.
2. Click **Add index source** and enter a Mubi Server index URL reachable from the Harness server, such as `https://server.example.com/api/agent-plugin-source/index.json`. Use the actual URL copied from the Server page; `localhost` applies only when the services run on the same host.
3. Find `@mubi-agent-plugins/edge-memory-mcp` in that index, select the compatible `0.1.1` version and confirm installation.
4. Configure the Edge address and query key as described next, restart Harness, refresh the browser and create a new `MubiAgent` session.

The `edge-memory-mcp@0.1.1` package contains the native `MubiAgent` preset, the `camera-memory` skill, tool restrictions and read-only stdio MCP. Installation needs neither manually entered development-machine paths nor an upload of the adjacent `mubi-agent-plugins` source directory.

The Server market has not yet published `0.1.1`. The release owner must first upload the built `mubi-agent-plugins-edge-memory-mcp-0.1.1.tgz` through Server's plugin management and publish it so it appears in the actual index. A local build artifact does not establish market availability; this document does not assert that this version has been published.

To manage a Profile with the official CLI in a runtime package, invoke [dsh.sh](dsh.sh). `plugin` must precede `--profile`, followed by the operation forwarded to pnpm, for example:

```bash
# 查看 Web Profile 的已安装依赖
bash deploy/dsh.sh plugin --profile web list --depth 0
```

Prefer the market entry above for business-plugin installation. The index and native confirmation page determine the source, version and compatibility.

## Edge query configuration

The official CLI reads model and Edge query configuration from `DSH_HOME/.env`, defaulting to `deploy/data/.env` inside the installation directory. Fill in the Edge query configuration using the groups in [.env.example](.env.example):

```dotenv
MUBI_EDGE_CAMERA_MEMORY_BASE_URL=http://192.168.1.40:9340
MUBI_EDGE_CAMERA_MEMORY_QUERY_KEY=
```

Replace the IP with an Edge API address reachable from the Harness host; `http://127.0.0.1:9340` applies only when Edge and Harness share a host. An administrator must enter a query key matching the target Edge's `EAVA_CAMERA_MEMORY_QUERY_KEY`. Keep it out of YAML, skills, launch commands, chat and version control. Add only the relevant variables to an existing `.env`, preserving model, proxy and other settings.

The runtime package uses bundled Node.js and pnpm and resolves MCP paths from the installed plugin package; do not configure `HARNESS_SOURCE_DIR` or `MUBI_EDGE_MEMORY_MCP_CLI`. To store persistent data separately, set an absolute path in the first launch command's environment, for example `DSH_HOME=/srv/mubi-harness-data bash deploy/start.sh --port 13080`. Setting `DSH_HOME` only in `.env` is insufficient because it is needed to locate that file.

Harness starts MCP as a stdio child process to query the existing Edge API; it listens on no additional HTTP port. Missing configuration, authentication failures and connection timeouts report their actual causes without switching to simulated data. “What happened on the cameras today?” uses structured queries; semantic search is reserved for specific similar scenes. The market-installed version determines the actual tool definitions and skill.

## Server service management

Run these commands at the runtime package's installation root:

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

Standard output and standard error go to `DSH_HOME/logs/harness-web.stdout.log` and `DSH_HOME/logs/harness-web.stderr.log` respectively. Logs are for deployment administrators only and may contain the first-login link.

For foreground diagnosis on the server, stop the background service before running [run.sh](run.sh). Ctrl+C ends the foreground process; use `start.sh` afterward to restore the background service:

```bash
bash deploy/service.sh stop
bash deploy/run.sh --host 192.168.1.30 --port 13080
```

## Optional Nginx entry

Direct LAN access needs no Nginx. For a reverse proxy, listen on the loopback address and provide the actual public domain:

```bash
bash deploy/start.sh \
  --host 127.0.0.1 --port 13080 \
  --public-url https://harness.example.com/ \
  --trusted-host harness.example.com
```

[nginx.conf.example](nginx.conf.example) is a root-path proxy example. Adjust it to the actual addresses and run `nginx -t`; HTTPS also requires certificates. Preserve the correct Host, WebSocket forwarding and public URL prefix. The runtime package neither installs nor starts Nginx.

## Upgrades, relocation and shared data

To upgrade the runtime package, first run `bash deploy/service.sh stop`, back up the complete `DSH_HOME` and `deploy/.service`, extract the new package for the same platform into a temporary directory, then replace the installation's `runtime`, `bin` and `deploy` launch files in place. Preserve existing `deploy/data`, a custom `DSH_HOME`, `deploy/.service` and `.env`; do not overwrite or empty their entire directories. Then run `bash deploy/start.sh` and check the service, browser login and business queries. Business plugins update separately through the market; installing a new Harness runtime package does not replace plugin upgrades.

The old development entry loaded MubiAgent configuration containing development-machine file URLs through `--patch`. Updated launch scripts no longer inject those overlays. Install `edge-memory-mcp@0.1.1` through the market, configure it, restart, refresh the browser and create a new session to use the packaged preset. Do not delete user data or rewrite historical sessions to remove old file URLs.

System services record absolute installation paths. Disable the old service before relocation. After relocation, an administrator must remove the old system-service definition and move the old `deploy/.service` configuration aside as a backup, then register again with the new installation directory, preserved data path and complete arguments. Scripts refuse to overwrite a same-named service owned by another directory.

All visitors share chats, workspaces, plugins and settings under the same owner identity. Multiple browsers can work in different chats, but each chat permits only one writing agent at a time. This entry provides no separate user accounts or per-person data isolation. User-selected business workspaces have their own paths; preserve their files separately.

The old workspace-root `harness-web` entry has been removed. Use the corresponding `deploy` commands for local development and server operation. Old session `cwd` values no longer support the old paths; create a new session in the current workspace.

Service registration, a responding port or an accessible page does not establish model or Edge query connectivity. On first deployment, verify platform-package startup, market-plugin installation, model calls and actual memory queries separately. Acceptance of boot startup requires the target host's actual full-reboot result.
