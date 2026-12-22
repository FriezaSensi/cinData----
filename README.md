# cinData 人机验证（Chrome 扩展）

聚焦网页上的人机验证弹窗，结合多运营商视觉大模型做目标定位、在页面上标注坐标，并支持通过本机 Python 桥接服务执行真实鼠标点击或滑块拖动。

- 当前版本：`1.4.12`
- 适用浏览器：Chrome / Edge 116+（Manifest V3）
- Python 桥接：仅使用标准库，**无需 `pip install` 任何依赖**
- 用途说明：**仅限授权测试环境使用**

---

## 目录结构

```text
cinData人机验证/
├─ manifest.json          # 扩展清单（版本号、权限、入口）
├─ package.json           # 项目元信息与 bridge 启动脚本
├─ keys.json              # 可选：集中配置各运营商 API Key（分享前务必清空）
├─ icons/                 # 扩展图标
├─ python/
│  ├─ mmvc_bridge.py      # 本机 Python 桥接服务（默认监听 127.0.0.1:8765）
│  └─ mmvc_click.py       # 点击辅助脚本
└─ src/
   ├─ background.js       # 后台服务（截图、聚焦弹窗、调用模型、执行操作、点击确认）
   ├─ content/            # 注入页面的内容脚本与样式（标注框、DOM 匹配）
   ├─ popup/              # 工具栏弹窗界面
   ├─ options/            # 设置页界面
   └─ lib/                # 纯逻辑模块（config/keyfile/keys/providers/llm/tasks/slider/bridge/guard/diag）
```

---

## 一、环境要求

1. **Chrome 或 Edge**（内核版本 `>= 116`）
2. **Python 3**（可选；仅在需要真实鼠标点击或滑块拖动时需要，无需安装第三方库）
3. **视觉大模型 API Key**（可选；支持 MiniMax、Google Gemini、Anthropic、OpenAI、通义千问、智谱 GLM、Moonshot Kimi、SiliconFlow、OpenRouter、DeepSeek 及自定义兼容协议）
   - 未填写 API Key 时会退回本地识别（仅框出人机验证弹窗区域，不做目标定位）。

---

## 二、部署步骤

### 1. 加载 Chrome / Edge 扩展

1. 打开浏览器，地址栏访问：
   - Chrome：`chrome://extensions/`
   - Edge：`edge://extensions/`
2. 打开右上角 **「开发者模式」**。
3. 点击 **「加载已解压的扩展程序」**，选择本项目根目录（包含 `manifest.json` 的文件夹）。
4. 在浏览器右上角扩展图标菜单中，将 **「cinData 人机验证」** 固定到工具栏，方便点击。

> 每次修改代码或 `keys.json` 后，请在扩展管理页点击该扩展的 **「重新加载」** 按钮。

### 2. 配置 API Key（二选一）

#### 方式 A：在扩展「设置」页配置（推荐）
1. 点击扩展图标 → 右下角 **「设置」**。
2. 选择 **运营商**、**请求协议** 和 **模型 ID**（支持预设下拉或手动输入）。
3. 填入 **API Key**，必要时点击 **「用推荐接口地址」** 自动匹配国内/国际节点。
4. 点击 **「测试连接」** 确认返回正常后，点击 **「保存设置」**。
5. 如需在多个模型间切换，可在顶部 **「模型方案（快速切换）」** 输入方案名并点击 **「存为新方案」**。

> 通过设置页保存的 Key 仅存放在本机浏览器的 `chrome.storage.local` 中，**不会**写入项目目录。

#### 方式 B：通过根目录 `keys.json` 集中配置
编辑项目根目录下的 `keys.json`：

```json
{
  "defaultProvider": "minimax",
  "activeProfile": "",
  "keys": {
    "minimax": "sk-cp-你的密钥",
    "gemini": ""
  },
  "profiles": [
    {
      "name": "MiniMax · MiniMax-M3.1-Flash",
      "provider": "minimax",
      "model": "MiniMax-M3.1-Flash",
      "apiKey": ""
    }
  ]
}
```

规则说明：
- `keys.json` 中只要填了非空 `apiKey`，就**优先覆盖**设置页里保存的本地 Key；留空则沿用本地保存的 Key。
- 修改后在扩展管理页重新加载扩展，或在设置页点击 **「重新读取 keys.json」** 即可生效。
- `keys.json` 未暴露在 `web_accessible_resources` 中，网页脚本无法读取。
- **分享项目前请务必确认 `keys.json` 中所有 Key 已清空。**

### 3. 启动 Python 桥接服务（真鼠标点击 / 滑块拖动必需）

如果只需要「页面内合成点击」，可以跳过这一步。  
如果需要 **Win32 真鼠标点击 / 拖动** 或 **CDP 精确点击**，在项目根目录打开终端运行：

```powershell
# 方式一（直接用 Python）
python python/mmvc_bridge.py

# 方式二（有 Node.js 时也可通过 npm 脚本）
npm run bridge
```

启动后默认监听 `http://127.0.0.1:8765`，提供以下接口：
- `GET /health`：查看当前后端与可用目标
- `POST /click`：接收坐标并执行顺序点击
- `POST /drag`：接收起终点并执行滑块拖动
- `POST /log`：接收扩展诊断日志并写入 `python/diag.log`

常用启动参数：

```powershell
python python/mmvc_bridge.py --backend win32   # 强制使用 Win32 SendInput 真鼠标
python python/mmvc_bridge.py --backend cdp     # 强制使用 CDP 精确点击
python python/mmvc_bridge.py --dry-run         # 只打印坐标，不实际点击/拖动
```

#### 使用 CDP 精确点击模式的额外步骤
CDP 模式不移动鼠标、不抢前台窗口，要求启动浏览器时开启调试端口：

```powershell
chrome.exe --remote-debugging-port=9222
```

> 默认 `auto` 模式下，桥接服务探测到 9222 端口有 CDP 会优先使用 `cdp`，否则自动退回 `win32`。

---

## 三、设置项说明

打开扩展 **「设置」** 页，核心配置分为四块：

### 1. 模型方案（快速切换）
- 支持把多组「运营商 / 地址 / Key / 模型 / 思考深度」保存为独立方案，点击即可切换，无需重填密钥。
- **「重新读取 keys.json」**：手动重载根目录密钥配置。
- **「复制为 keys.json 配置」**：将当前配置导出为 JSON 内容到剪贴板，方便备份或迁移。

### 2. 大模型运营商与接入
- **运营商 / 请求协议**：内置 `anthropic`、`openai`、`gemini` 三种协议适配器。
- **接口地址**：例如 MiniMax 国内站 `https://api.minimax.cn/anthropic/v1/messages`（国内站与国际站不可混用）。
- **思考深度 `effort`**：仅对 Anthropic / MiniMax 协议生效（`low` / `medium` / `high` / `xhigh` / `max`）。
- **默认指令**：快捷键 `Alt+Shift+V` 使用的默认指令。

### 3. 操作题型（要操作什么）
| 选项 | 说明 |
| --- | --- |
| `auto`（推荐） | 自动按页面提示词匹配题型 |
| `shapes-in-order` | 第一档 · 按顺序点击图形（视觉定位图标、图案、符号） |
| `text-in-order` | 第二档 · 按顺序点击文字（视觉逐字定位） |
| `text-below-in-order` | 第三档 · 按顺序点击下方文字（DOM 优先，取不到再回落视觉） |
| `slider` | 滑块验证 · 图像边缘轮廓匹配拼图缺口并拖动（不调用大模型） |

### 4. 操作方式（谁来执行）
| 选项 | 说明 |
| --- | --- |
| `auto`（推荐） | 按界面自动匹配：滑块走拖动，点击走真鼠标 |
| `python-win32` | Python 脚本用 Win32 SendInput 发真鼠标事件（会移动鼠标，需窗口在前台） |
| `internal` | 页面内合成鼠标事件（不依赖 Python 桥接） |
| `python-cdp` | Python 脚本用 CDP 精确点击（不动鼠标，需 `--remote-debugging-port=9222`） |
| `python-drag` | Python 脚本按住滑块拖到缺口位置 |

---

## 四、日常操作流程

### 方式一：通过扩展弹窗（常用）
1. 打开包含目标验证弹窗的网页，确保验证窗口在可视区域内。
2. 若使用真实点击 / 拖动模式，先确认终端里的 `mmvc_bridge.py` 正在运行。
3. 点击浏览器工具栏的 **「cinData 人机验证」** 图标。
4. 点击 **「识别并操作」**：
   - 弹窗进度条会实时显示识别阶段与落点结果；
   - 页面上会绘制带序号的落点标注框；
   - 操作（点选 / 拖动）完成后，扩展会自动点击验证组件里的 **「确认 / 确定 / 提交」** 按钮。
5. 如需清除页面上的标注框，点击 **「清除」**。

### 方式二：通过快捷键
- 默认快捷键：**`Alt+Shift+V`**（可在 `chrome://extensions/shortcuts` 修改）。
- 快捷键路径会使用设置页里保存的 **「默认指令」** 与 **「操作方式」**。

---

## 五、诊断日志

在设置页将 **「诊断日志」** 设为 **「开」** 并保持 `mmvc_bridge.py` 运行时：
- 扩展每个阶段的状态和报错都会发送到桥接服务的 `/log` 接口，并追加保存到 `python/diag.log`。
- 桥接服务自身的请求与执行日志保存在 `python/bridge.log`。

---

## 六、常见问题排查

| 现象 | 可能原因与解决办法 |
| --- | --- |
| 接口返回 `401` | Key 填错、已失效、域名不匹配（国内站 `api.minimax.cn` 与国际站 `api.minimax.io` 不能混用），或订阅 Key（`sk-cp-`）与按量 Key（`sk-api-`）混用。 |
| 接口返回 `402` | 按量付费账户余额/积分不足；请充值或改用订阅 Key。 |
| 接口返回 `404` | 接口地址（Endpoint）或模型名路径不对，点击 **「用推荐接口地址」** 核对。 |
| 接口返回 `429` | 请求过于频繁或触发速率限制，稍后重试。 |
| 提示「桥接服务没起来」 | 未启动 `python python/mmvc_bridge.py`，或设置的桥接地址与监听端口不一致（默认 `http://127.0.0.1:8765/click`）。 |
| Win32 模式点击偏移 | 确保目标标签页为当前活动页且浏览器窗口在前台；或改用 `--backend cdp` 模式获得零误差点击。 |
| 分享给别人会不会泄露 Key | 设置页保存的 Key 在浏览器本地存储中不会随文件夹带走；只要确认 `keys.json` 内所有 `apiKey` 为空即可安全分享。 |
