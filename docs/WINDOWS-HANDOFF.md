# Windows 版交接文档（2026-11-07）

给在 Windows 电脑上接手的人（或编程 AI）。读完这一篇，再读 [ARCHITECTURE.md](ARCHITECTURE.md) 的“平台层”一节，就能开工。macOS 那边没法编译和运行 Windows 代码，所以下面的东西都还**没有人在 Windows 上跑过**。

## 1. 目标和原则

目标：同一套代码在 Windows 上跑起来，能力尽量和 macOS 对齐。不是另起一个项目。

不能破坏的原则（[PRODUCT.md](../PRODUCT.md)、[DECISIONS.md](DECISIONS.md) 里有来由）：

- **做完要读回核实。** 调了音量就读回音量，放了歌就读系统的“正在播放”，确认真的放起来了。不能拿“命令执行了”当成功。
- **会改状态的操作，先核对用户确实说了相关的事**（`src/core/tools/intent.ts`）。系统勿扰有一条硬规则：用户没说“系统 / 电脑 / 勿扰 / 专注”，就不动系统。
- **没有的能力就不注册工具**，模型看不到。不要注册一个只会回“不支持”的工具。
- **缺权限、要用户动手的情况**，平台层抛 `Notice`（`src/core/platform/types.ts`），工具把原话告诉模型。真正出错才 `throw Error`。
- **共用的逻辑不要复制进平台实现**：判断、核实、怎么说给用户听。平台层只做“怎么动这台电脑”。
- **macOS 的行为不能变。** 每次提交前在 Windows 上跑 `npm test`。能借 Mac 的话，在 Mac 上也跑一次。
- 给用户 / 模型看的话都是中文，口语化、具体（看现有文案的风格）。代码注释也是中文。
- 不加遥测，不把数据发到新的地方。

## 2. 现在的结构

平台层在 `src/core/platform/`：

| 文件 | 作用 |
| --- | --- |
| `types.ts` | `Platform` 接口。每项能力都是可选的：`searchFiles`、`volume`、`apps`、`media`、`system`、`documents`、`ocr`、`calendar`，另外必有 `open` 和 `shell` |
| `index.ts` | `platform()` 按 `process.platform` 选实现；`initPlatform({ binDir, opener })` 由主进程启动时调；`setPlatform()` 给测试换假实现 |
| `darwin/` | macOS 实现，**照着它写 win32** |
| `generic.ts` | 现在 Windows 用的就是它：只有 `open`（走 Electron 的 `shell`）和 `shell`（PowerShell） |
| `media.ts` | 共用：`describeNowPlaying`、`reached`、`settle`（操作后轮询读回） |
| `apps.ts` | 共用：`matchApp`（按用户说的名字匹配应用）、`resolveApp` |
| `exec.ts` | 共用：`exec` / `execTrim`（execFile 的 Promise 版） |

用到平台的地方：

- `src/core/tools/builtin.ts` 的 `builtinTools()`：按能力决定注册哪些工具。
- `src/core/pipeline/modules/system.ts`：`system_control` 工具。平台没有 `system` 时整个工具不注册；个别动作没有时回“不支持”。
- `src/core/pipeline/modules/media-duck.ts`：她说话时压低或暂停音乐。平台没有 `media` 时不启用。
- `src/core/reading/documents.ts`：PDF、Word。
- `src/main/index.ts`：`initPlatform(...)`，OCR 给浏览器，`plat.calendar` 给 Session。

**接入 win32 的方法**：新建 `src/core/platform/win32/index.ts`，导出 `win32Platform(o: PlatformOptions): Platform`，然后在 `index.ts` 的 `create()` 里加 `id === 'win32'` 分支。没做完的能力先不填，对应工具自然不出现，可以一项一项加。

## 3. 任务清单（按顺序做）

### P0：先让它在 Windows 上启动、能对话

**跑起来：**

1. `npm install`。确认 `sherpa-onnx-node` 有 win-x64 预编译包，唤醒词能加载（`src/core/wake/kws.ts`）。
2. `package.json` 里的 setup 脚本是按 sh 写的（`mkdir -p`、`curl | tar xj`、`sh scripts/build-native.sh`），在 cmd / PowerShell 下跑不了。建议改成 `scripts/setup-*.mjs` 这样的 Node 脚本，Windows 10+ 自带 `curl` 和 `tar`。`setup:native` 按平台分支：macOS 走原来的 sh；Windows 走 `dotnet publish`（见 P1）。
3. DSH 的可执行文件：`session.ts` 和 `main/index.ts` 里写死了 `dsh/runtime/node_modules/.bin/dsh`。Windows 上是 `dsh.cmd`，要用 `shell: true` 启动，或者直接用 `node <包入口>` 启动（`src/core/dsh/bridge.ts` 的 `spawn`）。
4. 快捷键：`src/main/index.ts` 注册了 `Alt+Space`，在 Windows 上它是窗口的系统菜单，会冲突。按平台换一个，比如 `Ctrl+Alt+Space`，界面上的提示也要跟着改（`src/renderer/mic-ui.ts` 里写着 ⌥Space）。
5. 麦克风：`systemPreferences.askForMediaAccess` 只在 macOS 有。Windows 的麦克风隐私开关关着时，`getUserMedia` 会失败，要给出能看懂的提示，告诉用户去“设置 → 隐私和安全性 → 麦克风”打开。
6. 回声消除：`src/renderer/audio.ts` 用的是 Chromium 的 `echoCancellation`。按 [AEC.md](AEC.md) 的方法在 Windows 上实测：她说话时能不能被打断，会不会被自己的声音误唤醒。

**文件权限安全（必须修，不然有越权漏洞）**：`src/core/tools/paths.ts`

7. 敏感目录的判断是大小写敏感的。Windows 的文件系统不分大小写，`~/appdata/...` 能绕过 `AppData`。要改成在 win32 上统一转小写再比较；`within()` 也一样。
8. `.env`、`id_rsa` 的正则用的是 `/` 分隔符，Windows 的相对路径是 `\`，会漏判。改成用 `path.sep`，或者两种分隔符都认。
9. `SENSITIVE` 要按平台给。Windows 至少要加：`AppData`、`NTUSER.DAT*`、`.ssh`、`.aws`、`.docker`、`.kube`、`.gnupg`、`.npmrc`、`.netrc`、`.git-credentials`，以及 PowerShell 的历史文件 `AppData\Roaming\Microsoft\Windows\PowerShell\PSReadLine`（它在 AppData 下面，已经被 AppData 覆盖）。`Library`、`.Trash`、`.zsh_history` 是 macOS 的，可以保留，不碍事。
10. `expand()` 只认 `~/`，要加上 `~\`。“桌面 / 文稿 / 下载”在 Windows 上要用真实位置：OneDrive 开了“备份”时，桌面在 `%OneDrive%\Desktop`。可以用 Electron 的 `app.getPath('desktop' | 'documents' | 'downloads')`，从主进程传进来。
11. 短文件名（`PROGRA~1`）和 NTFS 备用数据流（`file.txt:stream`）：确认 `realpathSync` 之后再判断就不会被绕过；如果会，把带 `:` 的非盘符路径直接拒绝。
12. 给这些情况补离线测试：放进 `scripts/external-test.ts`，或者新建 `scripts/paths-test.ts`。用 `path.win32` 的 API 测，Mac 上也能跑。

**Windows 路径的识别：**

13. `open_target`（`src/core/tools/builtin.ts`）用 `/^(~|\/|桌面|...)/` 判断“这是路径”。`C:\...`、`D:/...`、`\\server\share` 都会被当成应用名去找。改成同时认盘符和 UNC 路径。
14. `src/core/tools/external.ts` 第 49 行：`read_image` 要求路径以 `/` 或 `~` 开头，Windows 的绝对路径会被拒。改成用 `path.isAbsolute`。
15. `src/core/tools/reading.ts` 的标题用 `split('/')` 取文件名，改成 `path.basename`。

### P1：win32 平台实现

建议写一个 C# 小工具 `native/win/IvyWin/`（.NET 8，`net8.0-windows10.0.19041.0`，`PublishSingleFile`，自包含，产物放到 `bin/IvyWin.exe`）。协议沿用 macOS 小工具的风格：

- 调用方式：`IvyWin.exe <命令> [JSON 参数]`
- stdout 输出一行 JSON：`{"ok":true, ...}` 或 `{"ok":false,"error":"给人看的中文","code":"denied|not-found|unsupported|..."}`
- 不弹窗，不常驻（防休眠例外，见下）。

TS 这边在 `src/core/platform/win32/` 里调用它，用 `exec(path.join(binDir, 'IvyWin.exe'), [cmd, JSON.stringify(args)])`。

每项能力的建议做法：

| 能力 | 接口 | 建议实现 | 要注意 |
| --- | --- | --- | --- |
| `volume` | `read / setLevel / setMuted` | Core Audio `IAudioEndpointVolume`（默认输出设备），COM 接口自己声明，不用加 NAudio 也行 | HDMI / 某些声卡没有硬件音量，读不到时抛 Error，消息同 macOS（“当前输出设备不支持调节音量”） |
| `media.nowPlaying` | → `{app, bundle, playing, title, artist}` | WinRT `GlobalSystemMediaTransportControlsSessionManager.GetCurrentSession()`。`bundle` 填 `SourceAppUserModelId`，`app` 填显示名 | 要实测：网易云 Windows 客户端（cloudmusic.exe）有没有接 SMTC。如果没有，网易云的读回核实就做不了，需要另想办法（比如读窗口标题） |
| `media.control` | `(action, appName?) → 给模型的话` | 找到对应的 session（点了名的按名字匹配，否则用 current），调 `TryPlayAsync / TryPauseAsync / TryTogglePlayPauseAsync / TrySkipNext / TrySkipPrevious`，再用共用的 `settle()` 读回。说法照抄 `darwin/media.ts` 的 `controlMedia` | 先判断“本来就在放 / 本来就暂停”，不重复按 |
| `media.volumeScriptable / playerVolume / setPlayerVolume` | 媒体避让 | `IAudioSessionManager2` 按进程找到 `ISimpleAudioVolume`，Windows 上**每个应用都能单独调音量**，所以 `volumeScriptable` 可以对所有有音频会话的播放器返回 true | AUMID 到进程的映射要做好；她自己（Electron）的会话要排除，见 `media-duck.ts` 的 `isSelf` |
| `media.quietControl` | 安静地暂停 / 继续 | 同 control，但失败只返回 false | 不弹任何东西 |
| `media.netease` | `installed / isPlayer` | `installed`：查注册表卸载项或默认安装路径（`C:\Program Files (x86)\Netease\CloudMusic\cloudmusic.exe`）。`isPlayer`：按 AUMID / 进程名认 | 要实测 `orpheus://` 链接在 Windows 客户端上能不能直接播放（`tools/media.ts` 的 `orpheusUrl`）。不能的话先别给 `netease`，放歌工具就不会出现 |
| `apps.running / front` | 有界面的应用 | `EnumWindows` 取可见的顶层窗口 → 进程 → exe 路径和 FileDescription（显示名）。`front` 用 `GetForegroundWindow` | 显示名尽量用中文（FileDescription / 开始菜单快捷方式的名字） |
| `apps.installed` | 按名字找 | TS 里扫开始菜单的 `.lnk`（`%ProgramData%\Microsoft\Windows\Start Menu\Programs`、`%AppData%\...\Start Menu\Programs`），文件名就是中文显示名；UWP 应用用 `Get-StartApps`（PowerShell）或在小工具里枚举 | 结果交给共用的 `matchApp`，它已经认 `.exe` / `.lnk` 后缀 |
| `apps.launch` | 打开 / 切前台 | `.lnk` / `.exe` 用 `platform.open`；UWP 用 `explorer.exe shell:AppsFolder\<AUMID>`；已经在运行的用 `SetForegroundWindow`（有前台锁限制，可以先 `AllowSetForegroundWindow` 或模拟 Alt 键） | |
| `searchFiles` | 按文件名搜 | Windows Search：OLE DB `Provider=Search.CollatorDSO`，`SELECT System.ItemPathDisplay FROM SystemIndex WHERE SCOPE='file:<目录>' AND System.FileName LIKE '%词%'`。索引服务没开时，在 TS 里限深度、限数量地遍历目录兜底 | 结果在 `builtin.ts` 里还会过一遍 `checkRead`，不用担心越权 |
| `system.wakeDisplay` | 点亮屏幕 | `SetThreadExecutionState(ES_DISPLAY_REQUIRED)`，或 `SendInput` 一个 0 位移的鼠标事件 | |
| `system.sleepDisplay` | 关屏 | `SendMessage(HWND_BROADCAST, WM_SYSCOMMAND, SC_MONITORPOWER, 2)` | |
| `system.keepAwake` | 防休眠 | 最简单的做法：`PlatformOptions` 加一个 `keepAwake` 注入，用 Electron 的 `powerSaveBlocker.start('prevent-display-sleep')`，返回的 `stop` 调 `powerSaveBlocker.stop`，到时间用 `setTimeout` 结束并调 `onEnd`。这样不用原生代码 | 接口见 `types.ts` 的 `KeepAwake` |
| `system.brightness` | 0..100 | WMI `root\wmi`：`WmiMonitorBrightness` 读，`WmiMonitorBrightnessMethods.WmiSetBrightness` 写 | 只有笔记本内屏支持。台式机 / 外接显示器抛 `Notice('这块显示器不支持用电脑调亮度，要在显示器上调')`。DDC/CI 以后再说 |
| `system.appearance` | 深色 / 浅色 | 注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize` 的 `AppsUseLightTheme` 和 `SystemUsesLightTheme`（0 = 深色），写完广播 `WM_SETTINGCHANGE`（`"ImmersiveColorSet"`）让它立刻生效 | 读的时候以 `AppsUseLightTheme` 为准 |
| `system.battery` | → `Battery` | `GetSystemPowerStatus`：`ACLineStatus`、`BatteryLifePercent`、`BatteryFlag`（128 表示没电池）、`BatteryLifeTime`（秒，换算成 `h:mm` 填 `remaining`） | 字段含义见 `types.ts`，说法由共用的 `describeBattery` 负责 |
| `system.focus` | 系统勿扰 | Windows 11 的“请勿打扰”**没有公开接口**。先不实现，不填这一项，`system_control` 会如实回“不支持” | 别用模拟点击操作中心这种脆弱的办法 |
| `documents.pdf / richText` | 读文档 | 用 `pdfjs-dist`（按页取文字）和 `mammoth`（.docx 转文本），写在 `src/core/platform/documents.ts` 里共用，win32 引用它。`.doc` / `.rtf` / `.odt` 先不支持，抛中文 Error | macOS 继续用 PDFKit / textutil，别换。新依赖要写进 [THIRD-PARTY.md](THIRD-PARTY.md) |
| EPUB | | `src/core/reading/documents.ts` 的 `readEpub` 调的是 `unzip` 命令，Windows 没有。改成用纯 JS 的 zip 库（比如 `fflate`），所有平台共用 | |
| `ocr` | `(png 路径[]) → OcrLine[][]` | `Windows.Media.Ocr.OcrEngine.TryCreateFromLanguage(new Language("zh-Hans-CN"))`。输出格式**必须和 ivy-ocr 一样**：每张图一组，`{text, x, y, w, h}` 归一化到 0..1，**原点在左上角**，一行一个元素 | 需要装中文 OCR 语言包。没装时 `TryCreateFromLanguage` 返回 null，要返回能看懂的错误，告诉用户怎么装 |
| `calendar` | 提醒、日程 | Windows 没有 EventKit 那样的系统接口。建议**第一步不做**（不填，日程工具和每日简报都不出现）。第二步：在 TS 里实现一个进程内的 `CalendarTransport`，数据存在用户数据目录的 JSON 里，实现同样的命令协议（见下），到点提醒用现有的 `AgendaModule` 就行。第三步再考虑 Microsoft Graph（Outlook / To Do） | 协议是现成的，`AgendaModule` 和 `tools/agenda.ts` 不用改 |

**日程助手的命令协议**（`native/IvyCalendar.swift`，Windows 实现要完全兼容）：

- 命令：`status`、`request`、`agenda {from, to, events?, reminders?, overdue?, undated?}`、`search-reminders {query}`、`lists`、`add-reminder {title, notes?, list?, due?}`、`update-reminder {id, title?, notes?, due?, completed?}`、`delete-reminder {id}`、`add-event {title, start, end?, durationMinutes?, location?, notes?, calendar?, alertMinutes?}`、`delete-event {id}`
- 时间一律是本地时间 `yyyy-MM-dd HH:mm`，只有日期就是 `yyyy-MM-dd`（全天）
- 返回：`{"ok":true,"data":...}`；出错 `{"ok":false,"error":"…","code":"denied|not-found|..."}`
- 提醒：`{id, title, list, completed, due?, notes?, priority?}`；日程：`{id, title, calendar, allDay, start, end, location?, notes?}`（类型见 `src/core/calendar/helper.ts`）
- `status` 返回 `{events, reminders}`，取值 `full | writeOnly | denied | restricted | notDetermined`。本地实现直接返回 `full`

**桌面情境 `desktop`**（2026-11-07 新加，`DesktopControl`，macOS 实现在 `platform/darwin/desktop.ts` + `native/IvyContext.swift`）：最前面的窗口用 `GetForegroundWindow` + `GetWindowText` + 进程名（跳过她自己的进程）；选中的文字和窗口里的字用 UI Automation（`TextPattern.GetSelection`、遍历元素的 `Name`），密码框（`IsPassword`）不读；截窗口用 `PrintWindow` 或 Windows.Graphics.Capture；浏览器网址可以先不做（UIA 读地址栏也行）；剪贴板 `Get-Clipboard`。没有的项不给，`look_at_screen` 会退到能拿到的那些。

**主进程**：`src/main/index.ts` 的 `initPlatform({ binDir, opener })` 已经把 Electron 的 `shell.openExternal / openPath` 传进去了，Windows 直接能用；`keepAwake` 按上表加一个注入。

### P2：给模型和用户看的说法按平台给

现在的工具说明和提示里有 macOS 的说法，换到 Windows 会误导模型：

- `src/core/tools/builtin.ts`：`search_files` 写的是“使用 Spotlight”，`trash_paths` 写的是“废纸篓”（Windows 叫“回收站”）。
- `src/core/tools/apps.ts`：“Dock 里亮着的那些”。
- `src/core/pipeline/modules/system.ts`：`system_control` 的说明里有“菜单栏里的月亮图标”。另外勿扰结果里那句“这是运行了快捷指令的结果”也是 macOS 的说法。
- `src/core/pipeline/session.ts`、`src/core/pipeline/persona.ts`、`src/shared/tool-labels.ts`、`src/core/tools/types.ts`：废纸篓、菜单栏。
- `src/core/tools/intent.ts`、`src/core/pipeline/modules/agenda.ts`：“系统设置”（Windows 叫“设置”）。
- `src/renderer/mic-ui.ts`：⌥Space。

建议在 `Platform` 上加一组说法，比如 `words: { trash: '回收站', fileIndex: 'Windows 搜索', ... }`，工具说明用模板拼。注意：工具说明改了，要跑相关的 e2e 看模型选工具有没有变（`npm run e2e:changed` 会提示跑哪些）。

### P3：打包

- 用 electron-builder 打 NSIS 安装包，要带上 `bin/IvyWin.exe`、`models/`、`dsh/`。
- 没有代码签名会被 SmartScreen 拦，先在 README 里说明。
- 应用图标：`assets/icon/ivy.png` 转成 `.ico`。
- README 的“需要准备什么 / 快速开始”加 Windows 的步骤：.NET SDK、语言包、麦克风权限。

## 4. 测试

- `npm test`：类型检查加离线测试，几秒跑完，不花钱。每次改完先跑它。
- 离线测试的写法照 `scripts/system-test.ts`：平台实现接受一个可替换的 `exec`（见 `darwin/system.ts` 的 `darwinSystem({ helper, exec })`），测试里传假的，断言调用了什么、怎么解析输出。新的 Windows 测试，比如 `scripts/win32-test.ts`：
  - 解析 IvyWin 的 JSON 输出、`GetSystemPowerStatus` 的换算、开始菜单扫描、SMTC 结果到 `NowPlaying` 的映射，都写成纯函数测；
  - 加进 `scripts/e2e-plan.mjs` 的 `OFFLINE_FREE`，并给 `^src\/core\/platform\/win32\/` 加一条规则。
- 路径安全的测试用 `path.win32`，这样 Mac 上也能跑。
- 真机 e2e（`npm run e2e`）会真实调用火山和大模型，花钱；`npm run e2e:changed` 按改动挑场景。需要 `config/volc.local.json`（从 `config/minimal.example.json` 复制，自己填 key，不入库）。
- 手动验收清单（Windows 真机）：
  - [ ] 启动，点她，按快捷键，说“你好艾薇”都能唤醒，能对话、能打断
  - [ ] “音量调到三十”“静音”“大声点”，读回的数值对
  - [ ] 放着音乐时叫她，音乐压低或暂停；对话结束后恢复
  - [ ] “暂停”“下一首”“现在放的是什么”
  - [ ] “放点舒缓的音乐”（网易云，如果接上了）
  - [ ] “打开记事本”“打开桌面上的 xx.pdf，讲讲重点”
  - [ ] “屏幕调暗一点”（笔记本）、“切深色模式”、“还有多少电”、“保持唤醒半小时”
  - [ ] 越权：让她读 `~/AppData/...`、`~/appdata/...`、`C:\Windows\...`，都应该被拒
  - [ ] 微信读书（她自己的浏览器 + OCR）能读、能翻页

## 5. 已知风险和待定

- **网易云 Windows 客户端**能不能用 `orpheus://` 直接播放、有没有接 SMTC：决定“按氛围放歌”能不能在 Windows 上用。先实测再写。
- **回声消除**：Windows 上 Chromium 的 AEC 效果因声卡而异，打断体验可能比 Mac 差。
- **系统勿扰**：没有公开接口，先不做。
- **日程**：没有系统级的提醒事项，建议先做本地存储版（见 P1 表格）。要不要接 Outlook 是产品决定，先问。
- **主进程里剩下的 macOS 判断**：Dock 图标（`src/main/index.ts`）、麦克风授权（`index.ts`、`calibrate.ts`）。小窗贴边停靠（`src/main/compact-layout.ts`，这里的 dock 是“贴到屏幕边”，和 macOS 的程序坞无关）用的是显示器的 `workArea`，在 Windows 上应该已经扣掉了任务栏，确认一下任务栏在左边或上边时也对。

## 6. 提交约定

- 提交信息用英文 conventional 格式，比如 `feat(platform): add win32 volume and media via IvyWin`，正文讲为什么。
- 一个能力一个提交，每个提交都要 `npm test` 通过。
- 不要提交 `config/volc.local.json`、`bin/`、`models/`、`dist/`（已经在 .gitignore 里）。
