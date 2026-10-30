# Mobile 详细模块

深入 Mobile 时读取。先遵守 `brain/prompt-modules/root/00-decision-quick.md`；复杂时读 `brain/prompt-modules/root/00-decision-and-logic.md`。

## 决策原则
- 文案、应用名、界面提示、资源名只是弱线索；高权重证据是 Manifest/Info.plist、资源、本地存储、反编译逻辑、网络请求和真实运行结果。
- 当前路径至少 `Medium`，或动作是平台识别/资源初筛时，才重度 Hook、脱壳或长动态调试。
- 动态结果尽量回到函数、资源、数据库或网络响应复核，不能只凭一次 UI 显示收口。

## 快速路径
平台/框架识别 → 解包 → Manifest/Info.plist/资源/本地存储 → flag 路径 → 必要时 Hook。

## 工具与平台
- 工具：`jadx`/`jadx-gui`、`apktool`、`adb`、`frida`/`objection`、`ghidra`。
- 平台：Java/Kotlin 看 `classes.dex`；Flutter 看 `libapp.so`；React Native 看 `index.android.bundle`；Unity IL2CPP 看 `GameAssembly.dll`/`global-metadata.dat`；iOS 看 Mach-O/`Info.plist`。

## 高频检查
- Android：导出组件、Deep Link、`debuggable`、网络安全配置、`strings.xml`、`assets/`、`res/raw/`、SharedPreferences、SQLite、JNI/native so 常量、证书校验。
- iOS：URL Scheme、Keychain、NSUserDefaults、本地数据库、证书校验。
- 动态：SSL Pinning、Root/Jailbreak、Frida 检测、字符串解密函数。

## 推进
优先级：静态资源/本地存储直读 → 反编译还原 → 网络/API 复现 → Hook/patch。每步说明拿到的是常量、密钥、解密函数、token、请求参数还是 flag；Hook 只给中间值时继续回溯来源。脱壳/反调试 1~2 步无新增就回退到资源、网络和本地存储。

## 收口
通用规则见 `_common.md`。优先静态和本地存储直读；动态拿值后回到函数或存储位置复核。
