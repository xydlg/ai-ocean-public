# 智擎版广告和素材采集

通过本机已登录的 ego lite 读取「智擎版 → 标准投放 → 通投」，在会话里按广告展示素材。「取一次」沿用当前所选账户。

## 加载和选户

在本支持组件目录运行 `python3 scripts/accounts.py load`。返回 `setup` 时，将 `card` 原样传给 `functions.request_user_input_async`，展示一张配置卡。主播名称、投放户号和监控间隔留空，账户版本预选智擎版。返回 `accounts` 时列出本机已登记的主播、户号、账户版本、间隔供选择。新增用 `load --new`。本轮已经选好主播和户号时直接取数。

用户提交后运行 `python3 scripts/accounts.py save --anchor "$anchor" --account-id "$account_id" --version "$account_version" --minutes "$minutes"`。户号保留为数字字符串，间隔为大于零的分钟数。账户配置保存在当前使用者的 `$CODEX_HOME/oceanengine-ad-monitor-public/accounts.sqlite3`，默认在 `~/.codex` 下。保存配置后等待用户发起单次采集或开始循环。

### 主播的成本标准

用户在分析过程中给出或修改可接受的成本时，以当前主播、完整户号和版本为准，将明确的指标和金额写入该档案。指标名写明口径，例如「单次付费成本」或「单次加企微成本」，金额以元计，含上限。后续修改同一指标时沿用原名。

```sh
python3 scripts/accounts.py set-limit --anchor "$anchor" --account-id "$account_id" \
  --version "$account_version" --metric "$metric" --max-yuan "$max_yuan"
```

每次分析单次采集、循环采集或旧快照前，运行 `python3 scripts/accounts.py list --account-id "$account_id"`，只取主播和版本也匹配的记录，读取最新的 `cost_limits_yuan`。个人标准以主播档案为准。出价和素材入选门槛保留各自的含义。

### 空间命名与复用

每个投放户号使用自己的 ego lite 空间。空间名取配置卡中选定的两个值，格式为 **主播名称 · 投放版本**。投放版本当前默认「智擎版」。只有名称已被其他空间占用时，才使用 **主播名称 · 投放版本（完整户号）**。

首次取数时创建空间。之后说「取一次」或启动循环监控，都复用本户的原空间和广告标签页，结束后保留并交回用户。同一户号改选主播或投放版本时，在原空间改名。原标签页被关闭时，在同一空间补开。整个空间被关闭后，下次取数按上述规则重建。

## 取一次

使用 [ego lite 入口](scripts/monitor.mjs)。浏览器由本机 `ego-browser` 提供。每次开始浏览器工作前执行 `ego-browser skill` 获取当前 CLI 指引。根据本轮客户端时区传入 IANA 时区名称。

```sh
node scripts/monitor.mjs --account-id "$account_id" --time-zone "$time_zone" \
  --anchor "$anchor" --version-label "$account_version" --directory "$visualization_directory"
```

`--directory` 取会话可视化目录的绝对路径。需要标准备用图时，增加 `--image-directory "$image_directory"`。本机离线渲染器需要指定 Playwright 包时，传 `--playwright-path "$playwright_path"`。只查原始数据时也传入本次选户的 `--anchor` 和 `--version-label`，省略报表目录和图片选项。

每一轮都在广告标签里重新载入管理页，核对户号、当天日期和 ≥ 0.1 元的筛选回显，再重读广告和素材。

空间编号和已验证的筛选链接按户号保存在本机 `$CODEX_HOME/oceanengine-ad-monitor-public/ego-spaces/`。正常取数直接运行上述命令即可。需要指定上轮成功返回的项目链接时可传 `--previous-url`。

旧空间或同户更换主播名时，若本轮返回 `workspace.requestedName`，在原空间完成一次改名。用 `listTaskSpaces()` 核对返回的 `spaceId` 和当前 `spaceName`，在 ego lite 空间栏右击这个名称，在「点击输入空间的新名称」文本框输入 `requestedName` 并回车。回读空间列表，确认相同编号已显示目标名。下一轮沿用这个空间及其广告标签。

## 筛选与汇报

1. 确认项目页起止日期都是今天，项目状态为「不限」，生效条件为**项目消耗 ≥ 0.1 元**。逐页读取合格广告。进入广告的「素材」后，核对户号、项目 ID、抽屉的两个日期和素材页码。若停在后页，先回第 1 页，记录首页的素材汇总。控件位置见[智擎版控件表](references/zhiqing-controls.md)。
2. 收录**消耗 > 100 元或付费次数 > 0**的素材。只有「直播间画面」时也按此条件收录。消耗恰好 100 元时须有付费。全部明细在同一页时直接筛选。
   多页时，用首页总消耗减去已核对明细的消耗，按分计算。计入已读的未入选行，同一素材和固定直播间各计一次。若余量在 0 至 100 元之间（含两端），其余单条消耗都不会超 100 元。也可从首页按消耗降序读取，核实排序后遇到低于 100 元的普通素材，即已收齐高消耗素材。满足任一条件且已覆盖首页素材总付费时，即可结束该项目。若需要补读、只剩一页且首页未按消耗降序，直接读后页，按 ID、消耗和付费核齐全表。其他情况下按付费降序补查，直至付费合计对齐。
3. 每条广告内按素材 ID 去重，固定「直播间画面」用本项目的同名行去重。合并后按消耗降序。每行保留素材名称、ID、消耗、展现、点击和付费。核对入选素材的付费合计与首页素材总付费。已确认当天没有合格项目时，返回项目数 0。
4. 从同一行一起读取指标和开关 `switchOn`，广告和素材各用自己的开关。两轮排序命中同一项目下的同一素材时，指标取最后一次命中的值，开关取本轮最近一次明确读到的状态。例如，先读到 5 次点击、开启，后读到 9 次点击、开关未知，报「9 次点击、投放中」。后一次明确读到关闭，就报「已关闭」。`true` 显示绿点「投放中」，`false` 显示灰点「已关闭」。本轮始终无法判读，或旧快照缺少开关字段时，显示「未记录」。只读开关也按实际开合状态记录。
5. 会话里先展示广告名称、项目 ID 和开关状态，同一行横排预算、出价、消耗、展现、点击和付费次数。紧接着列出该广告的入选素材，每条默认可见开关状态和四项指标。沿用随包模板和 `presentation.path`，按需提供 `presentation.imagePath`。页面零值显示 0，历史数据缺失显示「未记录」。出报失败时保留完整原始数据，可用 `writeReportFiles(report, output)` 重新生成。

取数后，有主播成本标准或用户要求建议时，先用一句话给出广告建议开关，再逐项给素材建议开关和一个关键数字，详细数据放在报表里。广告和素材各自计算。对「单次付费成本」，付费次数大于 0 时用消耗除以付费次数，按未四舍五入的值对照上限，等于上限也达标。在投且达标时建议保持开，持续超标且已核对回传时建议关。付费为 0 时标记「暂无」，按用户另行给出的零付费试投上限判断，缺少该标准时保留当前开关并观察。已关闭的对象要有支持重开的数据才建议重开。

取数和给建议时只读开关。用户另行明确指定广告或素材及目标状态后，按[智擎版广告和素材开关](references/zhiqing-controls.md#广告和素材开关)定位目标行，以实时开关为准，切换后回读确认。

## 循环与恢复

用户明确开始监控时立即采第一轮，往后按相邻两轮的开始时间计时。每个账户串行采集，错过的时点跳过。停止循环后交还并保留本户的空间和广告页。用户已设置按需汇报时，只在说「取一次」时在会话展示。读取预算、出价和状态用于报表，调整投放需要用户另行给出业务规则。

在活动会话中从 `scripts/monitor.mjs` 导入 `createMonitorSession`。用 `const session = createMonitorSession()` 创建本次采集会话，每轮调用 `await session.readRound({ accountId, anchor, versionLabel, timeZone, output })`。结束成功的工作后调用 `await session.finish()`，交回并保留最后的广告标签。单次命令自动完成此步骤。`workspace.spaceId` 和 `workspace.spaceName` 是浏览器中的实际编号和名称，`workspace.tabReused` 表示是否沿用已有广告标签。

测速时，整轮取数看 `elapsedSeconds`。每个项目的 `materialTiming` 按毫秒计时。`firstRowsMs` 从点击素材入口算到脚本首次读到本项目当天有数值的素材行，`afterFirstRowsMs` 从这一刻算到该项目素材核对完成，`totalMs` 是两段的总耗时。项目没有素材时，前两项为 `null`，`totalMs` 仍记录核对空表的耗时。出报另计 `presentation.htmlMs` 和 `presentation.imageMs`。

遇到错误时读取命令返回的错误码和 `spaceId`。若返回 `EGO_SPACE_REBIND_REQUIRED`，在原生空间栏核对原空间全名和其中唯一匹配本户的投放页，用 `listTaskSpaces()` 查出当前编号，再带 `--space-id "$space_id"` 重试。首次创建中断、原投放标签仍空白时，可在核实的那张标签上打开已选户的管理链接。登录或人工验证交接给用户后，等用户明确完成并交回，再用 `--space-id "$space_id" --resume-control` 恢复。
