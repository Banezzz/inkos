# 长篇小说工业化生产与一致性操作手册（Agent 复用指南）

本手册面向后续使用 InkOS 2.0 开展百万字级长篇创作与后期精修的 Agent 和作者。所有模板、CLI 命令与 Harness 工具均已内建在 `@actalk/inkos-core` 与 `@actalk/inkos-cli` 中——**后续开新书或接管存量书时，直接复用下列原生能力，不再在项目外手搓扫描、替换、精修或卷末校验脚本**。

---

## 一、全流程总览

```text
1. 开书立基
   story/book_rules.json (hardGuards) + story/outline/volume_map.md
        │
2. 角色差异化建档
   story/outline/roles/*.md → inkos polish cast --threshold 0.45
        │
3. 模型路由与防风格漂移
   inkos.json (modelOverrides + allowFallbackOnRateLimit + sceneOverrides)
        │
4. 连载期自动防呆
   Output Hygiene Gate + Hard Guards + 中文 AI 味本地体检 + 20 章套话冷却
   + inkos patch guidance add / cancel（带过期与覆盖的滚动指令）
        │
5. 卷边界状态校准
   PipelineRunner 自动触发 / inkos polish calibrate → 更新 story/volume_summaries.md
        │
6. 完本 / 阶段性后期精修
   inkos polish audit / inkos polish repetitions → inkos patch apply --dry-run / apply
   → polishChapterSegmented（占位符隔离分段精修）→ inkos polish compare（HTML 对照审校）
```

---

## 二、阶段 1：开书即立死规则（`hardGuards`）

在作品目录 `works/<book-id>/source/story/book_rules.json` 中配置 `hardGuards`。写手（`WriterAgent`）、修订（`ReviserAgent`）、状态结算（`PipelineRunner`）、补丁写入（`inkos patch apply`）和后期体检（`inkos polish audit`）全部共享这一份唯一真理源，触发违规时直接阻断并带结构化反馈自动重试，不会静默落盘。

### 可直接复用的 `book_rules.json` 模板

```json
{
  "version": "2",
  "protagonist": {
    "name": "主角姓名",
    "personalityLock": ["冷静克制", "目标驱动"],
    "behavioralConstraints": ["不无端降智", "不违背既定立场"]
  },
  "genreLock": {
    "primary": "都市商战 / 科技创业",
    "forbidden": ["玄幻修仙", "无脑打脸流水账"]
  },
  "narrativePerson": "第三人称有限视角",
  "prohibitions": [
    "架空世界观内严禁出现真实世界城市、地标与真实商业公司名"
  ],
  "enableFullCastTracking": true,
  "allowedDeviations": [],
  "hardGuards": {
    "forbiddenPatterns": [
      {
        "pattern": "(?<![a-zA-Z0-9])(北京|上海|深圳|广州|杭州|硅谷|华尔街|东京|伦敦|纽约|胡志明)(?![a-zA-Z0-9])",
        "label": "禁止真实城市与地标",
        "allowIfInBaseline": false
      },
      {
        "pattern": "微信|抖音|淘宝|字节跳动|阿里巴巴",
        "label": "禁止真实互联网平台名",
        "allowIfInBaseline": false
      }
    ],
    "requiredBalancedPairs": [
      { "open": "【", "close": "】", "label": "系统提示框成对闭合" }
    ],
    "forbidMarkdownBullets": true,
    "forbidCodeFences": true,
    "enforceInStateLedger": true
  }
}
```

关键字段说明：

- `allowIfInBaseline`：修订（`ReviserAgent`）时若设为 `true`，允许原稿已有匹配通过、仅拦截新增泄露；架空地名建议设为 `false` 彻底清零。
- `requiredBalancedPairs`：用括号深度栈校验，天然支持嵌套结构（如 `【任务进度：【子项】已完成】`），不会像简单正则那样把嵌套系统框截断。
- `enforceInStateLedger: true`：结算状态事实和摘要前同样过 `hardGuards`，防止违禁词或拒答模板污染 `story/current_state.md` 并在后续章节滚雪球。

---

## 三、阶段 2：角色差异化建档与入卷体检

长篇多角色极易在 200 章后趋同（全部变成“清冷嘴硬 / 温柔体贴”两套模板）。在 `story/outline/roles/` 下的角色卡使用标准小节标题（或可选的 HTML 注释元块），InkOS 会自动解析为 `StructuredRoleCard`。

### 标准角色卡模板

```markdown
# 林知微

<!-- inkos-role-card
summary: 理性务实的产品总监，嘴硬心细、重视数据证据
-->

## 性格
外冷内稳，对模糊承诺极度警惕，决策前习惯把最坏结果算透。

## 说话方式
短句居多，习惯先抛数字再给结论，情绪波动时反而语速变慢。

## 口癖
- 先看留存
- 别拿感觉当指标

## 互动风格
面对上司不卑不亢，面对熟人会用冷幽默化解尴尬，绝不撒娇讨好。

## 招牌动作
- 思考时用指节轻敲平板边缘
- 拆穿借口前先摘下眼镜擦一下

## 禁忌词
- 人家
- 讨厌啦

## 角色弧线
从只信数据的防御型执行者，成长为敢在不确定中押注长期价值的合伙人。
```

### 开写前与每卷开卷前必跑体检

```bash
inkos polish cast <book-id> --threshold 0.45
```

- 默认基于 `personality`、`voiceStyle`、`interactionStyle`、`arcEndpoint` 与列表字段计算两两 Jaccard 相似度。
- 若存在超过阈值的碰撞角色，会输出 `pair`、`similarity` 与 `sharedTraits`，先拉大角色差异再开卷。

---

## 四、阶段 3：多模型路由、场景覆写与 429 冷却策略

千万不要把高风险的静默回退留给写正文或精修阶段——一旦主力模型触发 429 静默切到另一种文风的模型，全书语感就会断层。在项目根目录 `inkos.json` 的 `modelOverrides` 中按阶段显式声明路由策略：

```json
{
  "modelOverrides": {
    "writer": {
      "model": "deepseek-v4.1-flash",
      "fallbackModels": ["claude-sonnet-4-5"],
      "allowFallbackOnRateLimit": false,
      "maxCooldownWaitMs": 300000,
      "sceneOverrides": {
        "intimacy": "deepseek-v4.1-flash",
        "business": "claude-sonnet-4-5"
      }
    },
    "reviser": {
      "model": "deepseek-v4.1-flash",
      "allowFallbackOnRateLimit": false,
      "maxCooldownWaitMs": 300000
    },
    "reviewer": {
      "model": "gpt-4o-mini",
      "fallbackModels": ["deepseek-v4.1-flash"],
      "allowFallbackOnRateLimit": true,
      "maxCooldownWaitMs": 30000
    }
  }
}
```

策略原则：

- **风格敏感阶段（`writer` / `reviser`）**：设 `allowFallbackOnRateLimit: false`。遇到 HTTP 429 时，InkOS 会解析 `Retry-After` / `resetAt`（含毫秒/秒时间戳与 HTTP-date）进入精准冷却，并在超出 `maxCooldownWaitMs` 时直接失败交由调度层等待重置，**绝不偷偷切换不同文风的模型**。
- **审稿与辅助阶段（`reviewer` / `radar` / `planner`）**：可设 `allowFallbackOnRateLimit: true` 并配置 `fallbackModels`，保证连载不因辅助通道限流而卡住。
- **特殊场景路由（`sceneOverrides`）**：对特定章节/场景（如高密度商战、情感戏、专业技术段落）指定专用模型，既保持基调一致又避免内容策略误伤。

---

## 五、阶段 4：连载期实时护栏与滚动指令

连载期间以下保护自动生效，无需额外脚本：

1. **Output Hygiene Gate（自动）**：每次 `WriterAgent` / `ReviserAgent` 输出落盘前，自动拦截 AI 拒答/元话语泄露（如“作为AI语言模型”“抱歉，我无法生成”）、未还原占位符（如残留 `〔SYS1〕` / `〔SCENE1〕`）、Markdown 代码块包裹、以及修订时异常腰斩（截断），并生成结构化重试反馈交给模型自我修复。
2. **零成本中文 AI 味体检 + 20 章套话冷却（自动）**：`reviewChapter` 每次审稿都会运行本地规则检查（`chinese-prose-linter.ts`），对高频套词、情绪标签替代动作、总结腔、同步群演反应以及近 20 章内超频复现的修辞（`ClicheCooldownTracker`）生成可追溯 `Observation`，不消耗额外 API 费用。
3. **带生命周期的滚动写作指令（`inkos patch guidance`）**：

```bash
# 添加一条仅影响后续 8 章的临时纠偏指令
inkos patch guidance add <book-id> \
  --id g-v2-pace \
  --text "接下来 8 章减少会议室复盘段落，把冲突推到一线现场" \
  --chapter 120 \
  --expires 8

# 方向变更时显式取代旧指令，避免新旧指令打架
inkos patch guidance add <book-id> \
  --id g-v2-pace-v2 \
  --text "第 125 章起收束研发线，转入发布会冲刺" \
  --chapter 125 \
  --expires 6 \
  --supersedes g-v2-pace

# 查看某章实际生效的指令 / 手动取消
inkos patch guidance list <book-id> --chapter 126
inkos patch guidance cancel <book-id> --id g-v2-pace-v2
```

---

## 六、阶段 5：卷边界自动状态校准

在 `story/outline/volume_map.md` 中清晰标注每卷起止章节（例如 `## 第1卷 · 初创突围` 下的 `### 第1-80章`）：

- 当 `PipelineRunner` 完成该卷最后一章时，会自动运行 `calibrateVolumeBoundary`：
  1. 以运行时权威状态快照（`RuntimeStateSnapshot`：活跃事实、未收束伏笔、已收束伏笔）为基准，重写或追加 `story/volume_summaries.md` 中对应卷的权威总结（随后自动被 `memory-retrieval.ts` 索引供下一卷检索）。
  2. 自动比对下一卷大纲中的前情回顾/初始状态段落，若发现与最新真实状态冲突（如金额、职位、关键人物关系漂移），产出 `calibration_discrepancy` observation 提醒先修大纲再开新卷。
- 也可以随时通过 CLI 手动触发或重算某一卷：

```bash
inkos polish calibrate <book-id> --chapter 80
```

---

## 七、阶段 6：完本与阶段性后期精修

### 1. 全书或区间零成本体检与跨章重复扫描

```bash
# 扫描全书或指定章节的 hardGuards 违规、输出卫生异常、中文 AI 味密度与跨章重复摘要
inkos polish audit <book-id>
inkos polish audit <book-id> --chapters 1-100,250 --json

# 专项扫描微动作口癖扎堆章节（hotspot chapters）、跨章复现短句与高频 4-gram
# （自动剥离成对【...】系统框，并自动排除角色卡人名）
inkos polish repetitions <book-id> --chapters 1-500
inkos polish repetitions <book-id> --tic-threshold 6 --min-chapters 10 --json
```

### 2. 精确原子修补（`inkos patch apply`）

修改单章错别字、设定穿帮、漏网地名或局部台词时，**禁止用正则批量覆写整本书**；始终使用精确单次补丁：

```bash
# 第一步：先 dry-run 验证唯一命中、hardGuards 与输出卫生
inkos patch apply <book-id> \
  --chapter 374 \
  --id fix-ch374-landmark \
  --find "他连夜飞往硅谷参加峰会" \
  --replace "他连夜飞往西岸科技城参加峰会" \
  --note "替换架空设定外的真实地名" \
  --dry-run

# 第二步：正式落盘（自动备份、同步 chapters/index.json 字数、写入幂等账本）
inkos patch apply <book-id> \
  --chapter 374 \
  --id fix-ch374-landmark \
  --find "他连夜飞往硅谷参加峰会" \
  --replace "他连夜飞往西岸科技城参加峰会" \
  --note "替换架空设定外的真实地名"
```

安全保障：

- 同一个 `--id` 重复执行会被幂等跳过（`already_applied`），不会二次替换破坏文本。
- `--find` 未命中或命中多处时直接拒绝（`rejected`），不留半截修改。
- 替换结果若触发 `hardGuards` 或输出卫生告警，原子回滚拒绝落盘。

### 3. 占位符隔离分段精修（程序化批量精修）

当需要对大批量章节只做文风去 AI 味、同时 100% 保护系统框（`【...】`）与已定稿特殊片段（如关键情感戏/专业台词）时，调用 `@actalk/inkos-core` 导出的分段精修管线：

- `extractProtectedSegments(content, protectedRanges)`：将受保护行区间替换为 `〔SCENE1〕`、将独立系统框段落（含嵌套 `【...】`）替换为 `〔SYS1〕`。
- `polishChapterSegmented(content, rewriter, options)`：按段落分块调用模型精修，每块强校验**占位符 1:1 精确一致**、输出卫生（0 拒答/0 代码块）、`hardGuards` 与长度底线；仅某块失败时支持带失败原因重试或保留该块原段，最终原子还原所有受保护内容。

### 4. 生成审校前后对照页

```bash
inkos polish compare <book-id> --chapters 1-100 --output ./review-compare.html
```

生成的单文件 HTML 内置搜索、章节切换与行级 diff，可直接发给作者浏览器验收。

---

## 八、后续 Agent 复用清单（禁止重复手搓）

遇到以下常见需求时，直接使用对应的 InkOS 2.0 原生入口，不再编写一次性外挂脚本：

| 以前需要手搓的脚本 / 人工步骤 | InkOS 2.0 原生替代方案 | CLI / Harness 工具入口 |
| :--- | :--- | :--- |
| 扫描违禁词 / 架空地名 / 括号成对 | `story/book_rules.json` `hardGuards` + 自动校验 | `inkos polish audit` / `post_production_inspect(action="audit")` |
| 排查 AI 拒答、代码块泄露、残缺截断 | `evaluateOutputHygiene`（写手/修订/补丁内置门禁） | 自动生效 + `inkos polish audit` |
| 全书 AI 味密度统计与高频套话追踪 | `lintChineseProse` + `ClicheCooldownTracker` | 自动写入审稿 observation + `inkos polish audit` |
| 跨章微动作口癖扎堆与无监督重复短句/4-gram 挖掘 | `scanCorpusRepetitions` + `MICRO_ACTION_TIC_FAMILIES` | `inkos polish repetitions` / `post_production_inspect(action="repetitions")` |
| 检查群像/女主设定是否同质化 | `parseStructuredRoleCard` + `checkCastSimilarity` | `inkos polish cast --threshold 0.45` / `post_production_inspect(action="cast")` |
| 429 限流手写 sleep / 防止切错文风模型 | `ModelRoutingController` + `allowFallbackOnRateLimit: false` | `inkos.json` `modelOverrides` |
| 临时写作叮嘱越攒越乱、前后冲突 | `GuidanceLedger`（自动过期 + `supersedes` 覆盖） | `inkos patch guidance add/list/cancel` / `manage_rolling_guidance` |
| 卷末暂停手写前情总结、人工核对下卷大纲 | `calibrateVolumeBoundary`（自动更新 `volume_summaries.md`） | `PipelineRunner` 自动触发 / `inkos polish calibrate` |
| 批量精准改字、手改 `index.json` 字数与备份 | `applyChapterPatchTicket`（幂等 + 备份 + 原子同步） | `inkos patch apply` / `apply_chapter_patch_ticket` |
| 精修保护系统框/关键片段、导出前后 diff 页 | `polishChapterSegmented` + `renderPolishComparisonHtml` | `@actalk/inkos-core` + `inkos polish compare` |
