# Nomi 远端 Agent 接入手册

将本文件全文交给另一台电脑上的 Agent。接收方准备远端执行环境，通过独立的 agent-link 通道与控制端交换运行包、进度和测试结果。通信与执行不依赖 Codex、Claude Code 或其他产品的聊天会话。

## 当前推荐：网站设备目录与持久配对

有 Fleet 首次接入包时，先使用其中的 `connect.cjs`：

```bash
node connect.cjs --state-dir /private/nomi-remote-state --name remote-machine-name
```

Windows 的 runner、记录和阶段目录使用非 C 盘，例如
`--state-dir F:/NomiRemote/agent-link`。网站 `/connect` 由已登录的管理者
下载首次接入包，控制端也可用 `nomi-fleet export-connector` 生成。
该包包含 `connect.cjs`、`connector.cjs`、`client.cjs`、`service.cjs`、
`private-json.cjs` 和 `site-access.json` 六个文件；其中的 Site 访问配置
和固定控制机身份用于地址发现，属于私密文件，不要贴进日志、任务
prompt 或提交到 Git。初次连接显示 8 位设备码，在网站 `/control`
确认后，Connector 直接与控制机交换、校验和安装三份运行包，
启动后台 Helper 并注册用户登录自启动。它不会安装或登录模型 CLI。

网站只维护设备身份、登记状态、最新地址和配对操作；后续任务、
运行包、进度和文件不经 Site 应用。控制机地址变化时更新目录，
连接失败后远端按固定设备 ID 取得并验证最新地址；发送业务凭据
前在同一连接完成身份挑战。已验证且健康的通道在网站故障时仍可
通信。当前公开地址由 cloudflared 提供，网络仍经过隧道服务，
不是物理纯 P2P；登记在线也不代表实际可达。

后续机器重启、断网恢复与运行包升级使用本机保存的设备身份，
不需要再次复制配对指令，也不需要保留交互 Agent 会话。
地址变化不会清空任务身份和执行记录，消息及文件的幂等重试不会
重复调用模型。执行或进程清理状态不明时不能换机重跑。
日常 workflow 从本机管理服务取得设备状态和选机结果，代码 Agent
由 workflow 的 `remote-cli` 命令或该类型专属模板显式调用。
登录和额度检查可在 runner 中配置无模型 preflight。

需要固定 executable 映射时，首次接入追加
`--commands-file /private/commands.json`，以免自启动环境的 PATH 不同。
包更新先排空当前任务并发布结果；执行结束不明时保留记录并停止重启。
验证期间可以加 `--no-autostart`；前台监督使用 `--foreground`。
Connector 的 `service install/status/uninstall --state-dir ...` 管理自身
用户级自启动，撤销配对在网站 `/control` 或本机管理页完成。

没有首次接入包且需要源码部署时，继续使用下面的 clone 与安装步骤。
旧两方通信或 SSH 的固定接入方式保留作显式替代；不要混用同一身份
运行多个会确认消息的接收进程。

## 给远端 Agent 的任务

你所在的电脑是 **远端执行机**。控制端目前是 Windows 上的 `F:/AIProject/Nomi`。目标是让控制端在指定 Agent 阶段使用这台电脑上已登录的 CLI 账号额度；未指定的阶段继续在控制端执行。

首选接入方式为 **远端主动访问控制端的 HTTPS agent-link 地址**。配对后启动常驻 `remote-helper`，由它接收 workflow 任务、启动远端子进程并回传进度和结果；初始化 Agent 会话结束后，helper 仍可执行新任务。远端无需开放入站 SSH 端口。已有可达 SSH 时，也可使用后面的固定 launcher，每次调用启动一个 `remote-agent`。

请依次完成环境检查、通信配对、运行包部署、helper 启动和连接验收。保留这台电脑上已有的代码及配置；读取本机适用的 AGENTS 和权限规则。缺少权限或必需输入时，通过已经建立的通道报告具体缺口，并继续能够独立完成的准备工作。

阶段执行时只处理收到的临时工作区。流程推进、权威验证、提交、push、PR 和最终化由控制端负责。配置与实现来源见 [pipeline README](../README.md#remote-agent-stages) 和 [架构说明](architecture/standalone.md)。

## 先确认输入

需要下面的信息，不能把示例值当成真实连接参数：

- **推荐接入信息**：控制端交付的六文件私有首次接入包，包含目录地址和固定控制机身份；不手工替换其中的身份或访问配置。已经配对时复用本机私有状态，不重新配对或传送 token。
- **旧两方通信接入信息**：仅选择此方式时，由控制端提供 HTTPS origin、一次性邀请和小型 `client.cjs` 的 SHA-256。HTTPS 证书正常校验；若控制端明确提供证书 pin，则同时核对 pin，不关闭校验。
- **helper 交付版本**：通过配对通道取得 `@nomi-ai/workflow`、`@nomi/agent-link`、`@nomi-ai/idea-pipeline` 三个运行包及 SHA-256，或包含远端实现的源码检出。
- **远端执行环境**：实际运行 helper 的账号、Node 入口、CLI 安装入口、登录状态以及可写的专用 runner、持久记录和阶段临时目录。workflow 显式提供 executable、参数数组和 stdin；helper 不要求注册 Agent ID。
- **可选 SSH 信息**：仅选择 SSH 时准备控制端可达地址、端口、登录用户和控制端公钥。SSH 私钥留在控制端，远端 CLI 的登录凭据留在远端。

运行包与账号配置独立：helper 运行包不含 Agent CLI，也不含登录凭据。

## 检查远端账号与执行环境

所有检查都必须对应**实际运行 helper 的用户**。桌面另一个用户已经登录 Agent，并不能证明 helper 用户能够使用该账号。SSH 接入时这就是 SSH 登录用户。

记录操作系统、登录用户名、Node 和 npm 版本，以及所选 CLI 的入口。版本和认证状态只使用该工具已确认的无模型查询，或由账号用户提供已有记录；自定义 CLI 不假定 `--version` 或任意 probe 一定不调用模型。优先匹配控制端的 Node 大版本；仓库没有另行声明硬性 Node engines，不能只凭一个建议版本判定兼容。

如果使用 Codex，先检查：

```text
codex --version
codex login status
```

尚未登录时，由目标账号用户完成 `codex login`；远端无法打开浏览器时，可以在账号允许设备码登录的前提下使用 `codex login --device-auth`。如果目的是使用订阅额度，检查认证方式为 ChatGPT；API key 认证走 API 用量计费。登录方式和设备码条件以 [官方 OpenAI 认证文档](https://learn.chatgpt.com/docs/auth) 为准。不要把控制端的 auth 缓存复制过来代替远端目标账号登录。

helper 的子进程必须在非交互环境中找到 Node 与所选 CLI。如果交互终端依靠 alias 或 profile 才能找到 CLI，为 helper 启动环境补充实际可执行目录。命令使用 literal argv 和 stdin，`shell:false`；脚本需要 workflow 显式选择 `node`、`sh` 或 `powershell.exe` 等解释器。没有默认 shell 拼接或 Agent/model 注入。

Windows 的 npm `.cmd` 入口需要主机配置安装位置映射，见后面的“部署后的命令入口检查”。这些映射只解决已安装程序的入口，不定义 Agent capability，也不选择模型或安装 CLI。

## 部署 helper

控制端必须确认所交付版本已经包含 `remote-helper`、原生 `remote-cli` 节点及其专属模板。workflow 和 idea-pipeline 的初始版本为 `0.1.0`，可选 agent-link 仍以实际交付版本为准，应使用交付包 SHA-256 或明确的源码版本核对内容，不能只比较包版本号。

**当前接入实现仍在控制端未提交的工作区中。仅 clone 或 pull 现有远端仓库版本，不能取得这份实现。** 不要为接入擅自提交；由控制端交付运行包，或提供包含这些修改的独立源码副本。以后实现已提交时，再使用对应 revision。

### 远端没有 Nomi 时先 clone

源码方式需要先取得 Nomi；如果只安装下面的三个运行包，可以直接使用专用 runner 目录，无需 clone 整个仓库。

当前控制端的 `origin` 为 `https://github.com/juliiiiiiiu/Nomi.git`，本地记录的默认分支为 `master`。使用一个新的远端目录，不能把控制端的 `F:/AIProject/Nomi` 当作远端已经存在的路径。下面的 F 盘路径是 Windows 示例；如果远端没有 F 盘，按该机器规则选择其他非 C 盘目录。

先确认 Git、Node 和 npm 可用。访问 GitHub 使用**远端用户自己的仓库读取授权**，与控制端 SSH 登录远端的授权分开。HTTPS 可复用已有 Git 凭据；如使用 GitHub CLI，可先检查 `gh auth status`，需要时完成 `gh auth login` 和 `gh auth setup-git`。不要将 token 写入 clone URL。若已有可用的 GitHub SSH key，也可使用 `git@github.com:juliiiiiiiu/Nomi.git`。

Windows PowerShell：

```powershell
git --version
$nomiCloneRoot = 'F:/AIProject/Nomi-remote'
if (Test-Path -LiteralPath $nomiCloneRoot) {
  throw '目标目录已存在；先检查其内容，或选择新的目录，不覆盖已有工作。'
}
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $nomiCloneRoot) | Out-Null
git clone --branch master https://github.com/juliiiiiiiu/Nomi.git $nomiCloneRoot
if ($LASTEXITCODE -ne 0) { throw 'clone 失败；检查网络、GitHub 读取权限及分支，不继续安装。' }
Set-Location -LiteralPath $nomiCloneRoot
Get-Content -LiteralPath AGENTS.md
git remote get-url origin
git rev-parse HEAD
```

Linux 或 macOS，在 helper 用户可写的父目录中执行：

```sh
git --version
nomi_clone_root="$PWD/Nomi-remote"
if [ -e "$nomi_clone_root" ] || [ -L "$nomi_clone_root" ]
then
  echo '目标目录已存在；检查内容或选择新目录，不覆盖已有工作。' >&2
  exit 1
fi
git clone --branch master https://github.com/juliiiiiiiu/Nomi.git "$nomi_clone_root" || exit 1
cd "$nomi_clone_root" || exit 1
cat AGENTS.md
git remote get-url origin
git rev-parse HEAD
```

记录实际 clone 路径、origin 和 HEAD，并读取后续涉及目录的规则。若报无仓库权限或分支不存在，返回具体错误，由控制端确认授权或正确 revision，不能宣称 clone 成功。若远端已有 Nomi，先检查 `git status --short`、origin 和 HEAD；可以复用匹配版本，也可以选择新目录，不清空已有 checkout。

clone 得到的是已提交源码。**当前应继续使用控制端交付的运行包，或取得包含远端修改的独立源码副本；单独 clone 后构建还不能启用这次新增的远端能力。** 以后控制端给出已发布的分支或 commit 时，先检出该 revision，再执行下方源码安装与构建步骤。接入 helper 不需要递归初始化 app 子模块、启动 UI 或执行移动端构建。

### 使用控制端交付的运行包

由**控制端 Agent**在已安装两个源码 workspace 的消费项目根目录执行以下交付命令。这不是远端 Agent 要在控制端目录执行的操作：

```powershell
$deliveryRoot = Join-Path (Get-Location) '.cache/remote-agent-delivery'
New-Item -ItemType Directory -Force -Path $deliveryRoot | Out-Null
npm.cmd run build --workspace=@nomi-ai/workflow
npm.cmd run build --workspace=@nomi-ai/idea-pipeline
npm.cmd pack --workspace=@nomi-ai/workflow --pack-destination $deliveryRoot --ignore-scripts
npm.cmd pack --workspace=@nomi/agent-link --pack-destination $deliveryRoot --ignore-scripts
npm.cmd pack --workspace=@nomi-ai/idea-pipeline --pack-destination $deliveryRoot --ignore-scripts
Get-ChildItem -LiteralPath $deliveryRoot -Filter '*.tgz' | Get-FileHash -Algorithm SHA256
```

控制端检查每条命令退出码，通过已配对的 agent-link 上传本轮实际生成的三个 `.tgz`，并发送 `package.offer` 与各文件摘要。远端 Agent 通过 `client.cjs receive` 读取 offer、通过 `download --sha256 ... --output ...` 取得文件；无需用户在机器间转发包。先核验 SHA-256，再在一个专用、空的 runner 目录安装。以下 Windows 路径和包名是示例，应替换为实际交付路径；`npm pack` 的输出文件名为准：

```powershell
New-Item -ItemType Directory -Force -Path 'F:/NomiRunner/runner' | Out-Null
New-Item -ItemType Directory -Force -Path 'F:/CodexWorktrees/remote-stages' | Out-Null
Set-Location 'F:/NomiRunner/runner'
npm.cmd init -y
npm.cmd install --omit=dev --ignore-scripts --no-audit --no-fund 'F:/NomiRunner/incoming/nomi-ai-workflow-0.1.0.tgz' 'F:/NomiRunner/incoming/nomi-agent-link-0.0.0.tgz' 'F:/NomiRunner/incoming/nomi-ai-idea-pipeline-0.1.0.tgz'
```

Linux 或 macOS 按同样方式使用 `npm`，选择 helper 用户可写的安装目录与临时目录。必须一起安装三个交付包；只复制 pipeline 的 `dist` 不能保证运行时依赖完整。安装成功后把交付摘要与结果通过 `client.cjs send --to controller` 回传。

安装后 helper 路径为 `<runner>/node_modules/@nomi-ai/idea-pipeline/bin/idea-pipeline.cjs`。实际阶段的源码由控制端另行传送；runner 不需要预先同步控制端业务 checkout。

### 安装和构建源码

源码开发使用两个独立仓库的同层 checkout：`<libraries>/workflow` 和 `<libraries>/idea-pipeline`。消费项目也可以把这两个目录设为 Git submodule 和 npm workspace。按 [仓库 README](../README.md) 和 [独立接入说明](architecture/standalone.md) 配置依赖。下面命令从 `<libraries>/idea-pipeline` 开始：

Windows：

```powershell
Push-Location '../workflow'
npm.cmd ci --ignore-scripts
if ($LASTEXITCODE -ne 0) { throw 'workflow 依赖安装失败。' }
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'workflow 构建失败。' }
Pop-Location
npm.cmd ci --ignore-scripts
if ($LASTEXITCODE -ne 0) { throw 'pipeline 依赖安装失败。' }
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'pipeline 构建失败。' }
if (-not (Test-Path -LiteralPath 'dist/index.js')) { throw '缺少 pipeline 构建产物。' }
if (-not (Test-Path -LiteralPath '../workflow/dist/index.cjs')) { throw '缺少 workflow 构建产物。' }
```

Linux 或 macOS：

```sh
(cd ../workflow && npm ci --ignore-scripts && npm run build) || exit 1
npm ci --ignore-scripts || exit 1
npm run build || exit 1
test -f dist/index.js || exit 1
test -f ../workflow/dist/index.cjs || exit 1
```

源码安装锁定 sibling workflow checkout；应检出消费者指定的 commit，再按依赖顺序构建。使用配对 helper/proxy 时还需安装可选 `@nomi/agent-link` peer；它使用包内 CJS 源文件，不另行生成 dist。普通本机与 SSH 执行不需要该 peer。产物存在只证明构建完成，仍须执行连接验收。源码 helper 入口为 `<idea-pipeline-repo>/bin/idea-pipeline.cjs`；下面使用安装包路径的 launcher 示例需要对应替换。

运行包交付与打包检查是传输和发布产物验收；项目日常消费仍可使用 Git submodule 与源码 workspace，不需要切换成 tgz。

### 部署后的命令入口检查

通用命令无需按 Agent 品牌注册 runner。workflow 使用 `type: remote-cli`，直接绑定 `command`、`args` 与 `stdin`；需要复用调用描述时，显式选择该类型的专属模板，例如 `template: {name: codex, version: "1"}`。内置模板为 `codex`、`claude-code`、`pi`，在独立的 `RemoteCliTemplateRegistry` 中注册，不作为命名子流程。

远端只需准备命令入口。原生 `.exe` 可直接使用绝对路径或加入 helper 的 PATH；Node 脚本可直接用 `command: node`、`args: [绝对脚本路径, ...]`。Windows npm shim 不能通过 cmd shell 隐式执行；确实从 npm 安装时，可在启动 helper 前配置下面的主机映射，只保留本机已安装的项：

```powershell
$env:NOMI_REMOTE_COMMAND_ALIASES = @'
{
  "codex": { "command": "codex", "npmPackages": ["@openai/codex"] },
  "claude": { "command": "claude", "npmPackages": ["@anthropic-ai/claude-code"] },
  "pi": { "command": "pi", "npmPackages": ["@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"] }
}
'@
```

也可以用任意中性命令名映射到实际 `node.exe` 与固定脚本前缀。例如 `my-tool` 映射到 `{ "command": "C:/Program Files/nodejs/node.exe", "prefixArgs": ["F:/InstalledTools/my-tool/main.cjs"] }`。映射只读接收机环境变量 `NOMI_REMOTE_COMMAND_ALIASES`，不能通过远端任务覆盖。模型、权限 flags、任务 prompt 和 CLI 行为留在 YAML 中显式声明。

部署后先用真实 Node 命令完成下面的联机验收，再对已确认安全的 CLI 版本或认证查询做检查；自定义命令不假定 `--version` 一定不调用模型。配置和认证留在远端，本机无需安装 remote-only CLI。通用执行器以退出码判定进程成功，不解析厂商终态或估算 token；任务成果仍由本机业务验证。

## 建立 agent-link 通道并启动常驻 helper

尚未配对时，先核验控制端提供的小型 `client.cjs` 的 SHA-256，再执行以下命令。用本轮真实 HTTPS 地址和一次性邀请替换占位符；client 会将私有凭据写到 `peer.json`。不要将该文件内容贴到聊天、发送给控制端或提交进仓库。

```powershell
node 'F:/NomiRunner/client.cjs' pair --url '<本轮 HTTPS origin>' --invite '<一次性邀请>' --name 'nomi-remote-machine' --config 'F:/NomiRunner/peer.json'
node 'F:/NomiRunner/client.cjs' send --config 'F:/NomiRunner/peer.json' --to controller --type agent.hello --json '{"purpose":"remote-command-helper"}'
node 'F:/NomiRunner/client.cjs' receive --config 'F:/NomiRunner/peer.json' --wait-ms 30000
```

已配对则复用 `peer.json`。通过通道取得运行包并完成安装后，**停止本机原来的被动收件进程**，核对其启动路径和配置归属再停止。该 peer 只允许一个持久 ACK 消费者；`remote-helper` 会接管收件、记录消息和执行，不与旧 receiver 并行运行。控制端也需停止同身份的旧 onboarding 收件进程，使用执行桥接接收任务回执。

先在前台启动，检查配置、目录及错误：

```powershell
node 'F:/NomiRunner/runner/node_modules/@nomi-ai/idea-pipeline/bin/idea-pipeline.cjs' remote-helper --config 'F:/NomiRunner/peer.json' --store-root 'F:/NomiRunner/helper-state' --workspace-root 'F:/CodexWorktrees/remote-stages'
```

验证前台启动后，如需退出 Agent 会话仍继续运行，可将同一入口作为独立后台进程启动。先结束前台 helper，避免重复启动：

```powershell
$nomiNode = (Get-Command node.exe).Source
$nomiHelper = 'F:/NomiRunner/runner/node_modules/@nomi-ai/idea-pipeline/bin/idea-pipeline.cjs'
$nomiArgs = '"{0}" remote-helper --config "F:/NomiRunner/peer.json" --store-root "F:/NomiRunner/helper-state" --workspace-root "F:/CodexWorktrees/remote-stages"' -f $nomiHelper
$nomiProcess = Start-Process -FilePath $nomiNode -ArgumentList $nomiArgs -WorkingDirectory 'F:/NomiRunner/runner' -WindowStyle Hidden -RedirectStandardOutput 'F:/NomiRunner/helper.stdout.log' -RedirectStandardError 'F:/NomiRunner/helper.stderr.log' -PassThru
$nomiProcess.Id
```

Linux 或 macOS 使用相同命令和实际绝对路径，交给该机器已有的进程管理器；临时测试可用 `nohup node ... >helper.stdout.log 2>helper.stderr.log &`。这只启动本机普通进程，不提供重启自启动；需要长期运行时再按机器运维方式配置服务。

`store-root` 保存持久请求身份与回执，重启时必须复用并保留，不将它作为阶段缓存清理。`workspace-root` 只存放收到快照后创建的独立阶段目录，不指向用户正在编辑的 checkout。helper 一次启动一个任务子进程，按请求身份防止重复执行；中断后状态不确定的任务失败并等待核对，不自动重复调用 CLI。取消、调用超时、控制端租约失效都会通知实际子进程，并等待进程树停止。helper 使用远端账号权限，这些临时目录不是操作系统安全沙箱。

## 控制端完成 agent-link 连接验收

控制端通过 `createRemoteCliWorkflowCapability` 配置固定 target：`type: agent-link`、本机私有 controller 配置路径、目标 peerId 与私有 `storeDir`。workflow 使用原生 `type: remote-cli`；直接命令描述 command、argv 与 stdin，或选择专属模板及其输入，不携带网络地址、token、cwd 或 Agent 注册表。通过 `registerRemoteCliTemplates` 注册内置模板，并将该注册表传给编译或规划入口。完整示例见 [pipeline README](../README.md)。

控制端可在已安装运行包的目录保存以下 `command-smoke.cjs`，执行 `node command-smoke.cjs <controller.json 的绝对路径> <peerId>`。两个参数来自已建立的通信身份；脚本不打印或传送配置内容，不调用模型：

```javascript
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.NOMI_IDEA_PIPELINE_REPO_ROOT ??= process.cwd();
const { createRemoteCommandAdapter } = require('@nomi-ai/idea-pipeline');
async function main() {
  const [configFile, peerId] = process.argv.slice(2);
  if (!configFile || !peerId) throw new Error('需要 controller 配置路径和 peerId');
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-command-smoke-'));
  const progress = [];
  const remote = createRemoteCommandAdapter({ targetName: 'smoke-machine', target: {
    type: 'agent-link', configFile: path.resolve(configFile), peerId,
    storeDir: path.join(path.dirname(path.resolve(configFile)), 'command-controller'),
  } });
  const result = await remote.run({ command: 'node', args: ['-e',
    "let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',part=>input+=part);process.stdin.on('end',()=>{console.log('fixture running 雪');process.stderr.write('fixture diagnostic\\n');setTimeout(()=>{require('node:fs').writeFileSync('remote-receipt.txt',input);console.log('fixture completed');},1500);});"],
    stdin: 'literal input 雪\n$HOME & no shell',
  }, { repoRoot, prompt: '', timeoutMs: 15000, attempt: 1,
    log: console.log, onProgress: event => progress.push(event) });
  assert.equal(result.ok, true, result.summary);
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /fixture running 雪/);
  assert.match(result.stderr, /fixture diagnostic/);
  assert.equal(fs.readFileSync(path.join(repoRoot, 'remote-receipt.txt'), 'utf8'), 'literal input 雪\n$HOME & no shell');
  assert(progress.some(event => event.state === 'running'));
  assert.equal(progress.at(-1)?.state, 'completed');
  console.log('命令执行、实时进度与文件回传通过；验收目录：', repoRoot);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
```

先发送真实 Node fixture，明确禁止调用模型。fixture 输出 Unicode、接收 literal stdin、在阶段目录写入一个文件并保持运行到可观察心跳；本机应看到 running、日志和 completed，并在核对输入摘要后得到该文件。再验证非零退出、取消、超时、断连和本机输入漂移：失败或输入漂移不能覆盖本机修改，取消应等远端实际停止后结束。仅收到普通消息或 `helper.ready` 不能替代这些验收。

远端 Agent 将实际 peerId、helper PID、Node 版本、目录、三包 SHA-256、CLI 入口检查与 blocker 通过 `client.cjs send --to controller` 回传。不要传 token、私钥、auth 文件、API key 或完整环境。真实 CLI 模型任务在用户授权的阶段中另行验证，Node/mock 通过不代表模型调用、账号额度或具体 CLI 的取消已经通过。

## 准备 SSH 与固定 launcher

以下仅适用于选择 SSH 的接入方式。确认 SSH server 正在监听，目标用户能够写入阶段临时目录，并能访问 Agent 所需的网络。临时目录单独存放；Windows 示例使用非 C 盘，实际路径服从该机器的存放规则。

将控制端提供的**公钥**追加到该 SSH 用户正确的 authorized keys 文件，保留已有授权。Linux 或 macOS 按当地 SSH 配置检查文件权限。Windows 普通用户通常使用用户目录下 `.ssh/authorized_keys`；属于 Administrators 的用户默认使用 `%ProgramData%/ssh/administrators_authorized_keys`，并有专门 ACL 要求。按 [Microsoft OpenSSH 密钥管理文档](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_keymanagement) 检查，不能把公钥加到错误用户的文件中。

从远端 SSH server 的主机**公钥**生成 SHA-256 指纹，返回给控制端用于首次信任核对。典型命令如下，主机配置可能使用其他 host key 路径：

```sh
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256
```

Windows 示例：

```powershell
ssh-keygen -lf "$env:ProgramData/ssh/ssh_host_ed25519_key.pub" -E sha256
```

固定 launcher 必须直接继承 stdin、stdout、stderr，运行：

```text
<absolute-node> <absolute-helper> remote-agent --stdio --workspace-root <remote-temp-root>
```

使用绝对路径，按远端实际 shell 正确引用带空格的路径。推荐生成一份固定脚本，再将其绝对路径作为 `remoteCommand`。以下示例须填写本机真实的 Node、CLI、helper 和临时目录路径。

Linux 或 macOS 的 launcher 示例，文件需具有执行权限：

```sh
#!/bin/sh
export PATH="/actual/agent-cli-directory:/actual/node-directory:$PATH"
exec /actual/node-directory/node /srv/nomi-runner/node_modules/@nomi-ai/idea-pipeline/bin/idea-pipeline.cjs remote-agent --stdio --workspace-root /srv/nomi-stages
```

Windows 默认 SSH shell 为 cmd 时，可使用 `F:/NomiRunner/run-stage.cmd`：

```bat
@echo off
set "PATH=F:\ActualAgentCliDirectory;C:\Program Files\nodejs;%PATH%"
"C:\Program Files\nodejs\node.exe" "F:\NomiRunner\runner\node_modules\@nomi-ai\idea-pipeline\bin\idea-pipeline.cjs" remote-agent --stdio --workspace-root "F:\CodexWorktrees\remote-stages"
```

若 Windows SSH 默认 shell 是 PowerShell，按实际 shell 调用该脚本；不要假定交互终端和 SSH 的 shell 相同。固定启动命令与环境应在 SSH 会话中检查。

stdout 专用于 helper 的 JSONL 协议：launcher、shell profile 和包装脚本不要向 stdout 打印欢迎语或准备日志。诊断可以写 stderr。**不要用 `echo <request> | launcher` 做成功验收**，因为它会在任务运行时关闭 stdin；helper 会把 EOF 当作取消。控制端 adapter 会保持 stdin 打开，并在需要时发送取消帧。

## 返回连接信息

SSH 方式完成远端准备后，将以下信息通过已建立的 agent-link 通道返回给控制端 Agent，填写真实值。尚无独立通信通道时才由用户协助转交一次连接参数。此时状态为 `ready_for_controller_test`，不能声称已通过控制端连机验收。

```json
{
  "status": "ready_for_controller_test",
  "os": "实际操作系统",
  "sshHost": "控制端可访问的地址",
  "sshPort": 22,
  "sshUser": "实际登录用户",
  "hostKeyFingerprint": "SHA256:实际指纹",
  "nodePath": "Node 绝对路径",
  "nodeVersion": "实际版本",
  "cliCommand": "workflow 将使用的实际 executable 或主机 alias",
  "cliVersion": "实际版本，或未通过无模型查询确认",
  "authentication": "该 CLI 的远端用户登录方式",
  "cliSpawnCheck": "passed、entrypoint-resolved-no-probe 或明确失败原因",
  "remoteCommand": "按实际 SSH shell 验证过的固定 launcher 命令",
  "workspaceRoot": "远端可写临时目录",
  "deliverySha256": {
    "workflowPackage": "收到的 workflow tgz SHA-256",
    "agentLinkPackage": "收到的 agent-link tgz SHA-256",
    "pipelinePackage": "收到的 pipeline tgz SHA-256"
  },
  "blockers": []
}
```

源码方式用具体源码 revision 和未提交输入的内容核验记录代替三个交付包哈希。不要在返回信息中包含私钥、auth 文件、API key 或完整环境变量。

## 控制端完成连接验收

以下步骤由**控制端 Agent**执行，只适用于 SSH；远端 Agent 通过通信通道配合排查。

1. 用回传信息建立 SSH alias，例如 `nomi-token-box`，设置 `HostName`、`User`、`Port`、`IdentityFile` 与 `IdentitiesOnly yes`。私钥若有口令，应提前加载到 SSH agent。
2. 对照远端提供的主机指纹完成首次 known_hosts 信任。pipeline 固定使用 batch mode 和严格主机校验；不要通过关闭主机校验来让验收通过。这两种模式的行为见 [OpenSSH 配置手册](https://man.openbsd.org/ssh_config)。
3. 验证非交互登录：

```sh
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15 nomi-token-box whoami
```

4. 在 `idea-pipeline.config.json` 中添加真实 `remoteAgents.targets`，先令 `stages` 为 `{}`。例如：

```json
{
  "remoteAgents": {
    "targets": {
      "token-box": {
        "type": "ssh",
        "host": "nomi-token-box",
        "remoteCommand": "远端回传并验证过的固定 launcher 命令"
      }
    },
    "stages": {}
  }
}
```

这是合入现有配置的字段片段；保留其他字段。如果控制端设置了 `NOMI_IDEA_PIPELINE_REMOTE_CONFIG`，它优先于配置文件，应确认两者选择的是同一目标。

5. 将下面代码保存为控制端 `.cache/remote-agent-smoke.cjs`，在仓库根目录执行 `node .cache/remote-agent-smoke.cjs`。它直接调用远端 mock，不使用真实模型额度，也不进入 idea 提交或交付生命周期。CLI `--dry-run` 会留在本机，因此不能代替这项 SSH 验收。

```js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.cwd();
process.env.NOMI_IDEA_PIPELINE_REPO_ROOT = root;
const { createRemoteAgentAdapter, parseRemoteAgentConfiguration } = require(
  '@nomi-ai/idea-pipeline',
);
const raw = process.env.NOMI_IDEA_PIPELINE_REMOTE_CONFIG
  ? JSON.parse(process.env.NOMI_IDEA_PIPELINE_REMOTE_CONFIG)
  : JSON.parse(fs.readFileSync(path.join(root, 'idea-pipeline.config.json'), 'utf8')).remoteAgents;
const config = parseRemoteAgentConfiguration(raw);
assert.ok(config.targets['token-box'], '缺少 token-box 目标');
fs.mkdirSync(path.join(root, '.cache'), { recursive: true });
const repoRoot = fs.mkdtempSync(path.join(root, '.cache', 'remote-connection-'));
const events = [];
createRemoteAgentAdapter({ agent: 'mock', targetName: 'token-box', target: config.targets['token-box'] })
  .run({ prompt: 'Connection smoke test only', repoRoot, timeoutMs: 15000,
    attempt: 1, log: console.log, onProgress: event => events.push(event) })
  .then(result => {
    assert.equal(result.ok, true, result.summary);
    assert.ok(events.some(event => event.state === 'running'));
    assert.equal(events.at(-1)?.state, 'completed');
    assert.ok(fs.existsSync(path.join(repoRoot, '.commit-summary.md')));
    console.log('SSH 协议、实时进度、文件回传通过；验收目录：', repoRoot);
  })
  .catch(error => { console.error(error); process.exitCode = 1; });
```

mock 执行很快，不保证跨过一秒产生心跳；此处验收 `running` 和 `completed` 即可。它证明 SSH 与 helper 交接成功，不能证明真实模型账号的额度或模型可用性。

6. 验收成功后，仅为用户选定的阶段设置路由。例如将 `stages` 改为 `{ "planning": "token-box" }`，让 Agent workflow planner 使用远端；它不新增一个 CLI planning 命令。需要远端实现时再选择 `dispatch`。最后在实际授权任务中验证所选 backend 的真实调用和取消行为，记录该机器的实际结果。

本机应持续看到远端日志和运行状态。完整结果校验后才应用；失败、断连或本机输入漂移时不覆盖本机文件。若报告停止未确认，保留远端临时目录并检查该次调用的实际进程，不把关闭 SSH 连接当作停止证明。
