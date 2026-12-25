# 在智擎版执行本场调整

新托管场次用 `session.py start --autopilot` 一次登记全部四项权限。`python3 scripts/action_log.py scope --session "$session"` 可查询当前范围。如果用户现在把已有只读场次转为整场托管，在该场执行一次下列命令。仅授予部分字段时只列对应字段。

```sh
python3 scripts/action_log.py scope --session "$session" --allow budget bid project-switch material-switch
```

`--allow` 精确替换当前范围。撤回托管时用空的 `--allow` 清除。单个对象的临时指令只用于指定对象，不能登记为整场全户权限。已在托管范围内的各个对象可分别操作。收到停止指令或发现控制权已交回时，先停下尚未执行的操作。已经提交的操作按实页核实。

## 找到这一轮的对象

用 `node scripts/round.mjs --session "$session" --interactive` 所保持的 ego 空间。先运行 `ego-browser skill`。取本户快照中的完整户号和 `workspace.spaceId`，用 `listTaskSpaces()` 核对编号、空间名及控制权仍为 `agent`。在该空间的 `tabs()` 中找到本轮用于取数的管理页，核对 `https://ad.oceanengine.com`、URL 的 `aadvid` 与页面显示的完整户号。保留其他标签及已有编辑内容。使用当前实页的快照、可见文字和本项目唯一的行，按户串行处理。

开场盘点时回到该标签的通投项目表，清空「输入项目ID或名称后回车搜索」，项目状态选「不限」。用「更多筛选 → 重置筛选项 → 确定」清除消耗等筛选，核对已选条件为空。从项目第 1 页逐页记录完整项目 ID、名称、同行开关及投放状态。等页码和行 ID 更新后再读下一页，核对末页去重项目数等于列表「共 N 条记录」。总数变化时重新盘点，页面明确显示空表才记为 0。该清单覆盖零消耗项目，常规业绩报表仍使用原筛选。

整场指定的专用户内，各条本场广告都可管理，后续新出现的本场项目也纳入。已知共享户按平台可核实的主播归属或已有本场项目清单匹配。有重名或确切的归属冲突时，仅暂缓有疑义的对象。需要核实报表阈值以下的素材时，打开对应项目的素材表按 ID 和实页开关定位。

逐户确认归属后，在本支持组件目录运行 `python3 scripts/session.py inventory --session "$session" --account "$account"`，从标准输入提交本户完整项目清单。用 `--show` 回查清单及版本。以下 JSON 为合成示例。执行时填本场明确的项目 ID、盘点依据，以及用户实际授权的金额范围（元）。某个项目只授权开关时只保留它的 `id`。更新时传入已有 `expectedRevision` 并保留本户全部已登记项目。

```json
{"expectedRevision":0,"projects":[{"id":"001","budget":{"min":"20","max":"80"},"bid":{"min":"1","max":"4"}},{"id":"002"}],"evidence":"示例：已逐页核对该户本场项目与金额授权"}
```

本场明确限制可调项目的日预算授权总额时，开场加 `--budget-envelope-yuan "$amount"`（元）。已有活跃场次使用 `python3 scripts/session.py set-budget-envelope --session "$session" --budget-envelope-yuan "$amount"`。该值约束所有已选账户清单中 `budget.max` 的合计，包括尚未调额的项目；仅授权出价或开关的项目不占用额度。实际消耗继续从广告观测读取。`session.py get` 和 `inventory --show` 返回 `budgetEnvelopeFen`（授权总额，分）及 `allocatedBudgetMaxFen`（已分配上限合计，分）。两值为空表示本场沿用逐项目校验。收窄总额前，先将项目上限合计降至新额度内。场次进入收场后只能维持或收紧总额。

| 操作字段 | 当前页面如何定位与核对 |
|---|---|
| `budget` | 在通投项目表按完整项目 ID 找到唯一行，核对广告名称与同行「投放设置」的预算。通过该行预算旁实际可见的编辑入口，或该项目的编辑页，核实字段显示的预算周期、币种、类型及原值。仅提交与决策同一周期、同一含义的字段。若预算来自其他层级、共享预算或本页只读，就记录当前情况。 |
| `bid` | 从同一项目行核对原出价。在该项目的实际出价设置里读出计费或优化目标、字段名、单位、原值以及页面显示的取值限制。同一页若有多个出价，匹配决策对应的转化事件及出价方式。若必须改优化目标、竞价策略或其他设置才能编辑，结束这笔操作并说明原因。 |
| `project-switch` | 在通投项目表按完整项目 ID 与名称定位同行 `td.td-switch`。按开关自身的状态判断，同时保留平台显示的投放状态和原因。 |
| `material-switch` | 打开已核实项目的「素材」，再核对抽屉项目 ID。按素材 ID、名称定位同一行。固定「直播间画面」按该项目内唯一同名行定位，其收据标识用 `live`。 |

开关外层、拇指的开合标记及禁用态沿用 0.11 已核对的定位。[智擎版控件与开关](../../oceanengine-ad-monitor-egolite/references/zhiqing-controls.md)

## 查看项目操作日志

在「标准投放 → 通投」按完整项目 ID 找到该行，点击缩略图旁的「素材」。在右侧面板核对顶部项目 ID，在「数据概览」下方、与「素材」「数据」同一排的「诊断」和「详情」之间点击「日志」。已在该项目的日志页时直接读。激活后「日志」带下划线，网址路径为 `std-drawer/log/{项目ID}/{另一ID}/material`。

在 ego lite 已受控的本户标签 `page` 上，从 0.2e 安装目录导入 [project-log.mjs](../scripts/project-log.mjs)。`skillDir` 为本次加载的 0.2e 绝对目录。下面的调用可从项目列表、该项目的素材面板或已打开的日志页开始。`projectPage` 可取本户快照记录的项目页码，目标已在当前页时可省略。

```js
const { pathToFileURL } = await import('node:url');
const { join } = await import('node:path');
const { readProjectLogPage, projectLogControls } = await import(pathToFileURL(join(skillDir, 'scripts/project-log.mjs')).href);
const logPage = await readProjectLogPage(page, { accountId, projectId, projectPage });
```

脚本按表头读取当前页的「操作时间、操作人、操作动作、操作结果」，保留任务 ID 和启停方向。平台先出表头，等明细或明确的空表提示再汇报。`pageNumber`、`hasNext` 标明本页和后页状态。需要翻页且 `hasNext` 为 `true` 时点 `projectLogControls.next`，等日志表页码和明细都已更新，再读下一页。操作动作写「修改调控任务」时按该任务记录，区分项目本身的启停。

脚本让日志页保持打开。借用托管轮次的标签时，在 `ready` 后查看，查完用 `projectLogControls.materials` 点回同一抽屉的「素材」，核对项目 ID 和素材路由后继续采集。投放操作的生效状态仍按同一项目、同一字段刷新回读。

## 预算和出价的编辑控件

在交互轮次报告 `ready` 后，从该户快照取 `workspace.spaceId`、`workspace.pageLabel`、项目完整 ID 和 `projectPage`。在 0.2e 目录执行下列命令。`--field budget` 对应项目日预算，`--field bid` 对应项目出价。省略 `--value` 只打开编辑框。较早的快照没有标签名时，仅当空间中该户管理标签唯一才可省略 `--page`。项目就在当前页时可以省略 `--project-page`。

```sh
node scripts/amount-draft.mjs --space-id "$space_id" --page "$page_label" --account "$account" \
  --project "$project" --project-page "$project_page" --field budget --old "$old" --value "$target"
```

脚本复用该户已受控的标签。从只读素材抽屉返回项目表时保留列表筛选，优先查当前页，必要时用采集到的页码定位。它核对顶栏户号、完整项目 ID、同行字段与原金额，再悬停对应字段，点击「预算」或「出价」旁的铅笔。已有编辑草稿时保留现场。

| 字段 | 脚本识别的控件 | 如何读结果 |
|---|---|---|
| 日预算 | 「修改项目预算」中的「项目日预算」输入框、预算方式、生效方式、该弹层的「取消」「确定」 | `budgetMode` 和 `effectiveMode` 分别显示当前预算方式和生效时间。核对它们符合决定，再看 `draftValue`、`confirmEnabled` 和 `validationMessage`。调整幅度限制以该次平台提示为准。 |
| 出价 | 如出现「修改出价风险提示」，点「我知道了」进入「项目出价」。在此弹层识别项目出价框和「取消」「确定」 | 保留风险提示的提醒偏好。核对 `oldValue`、`draftValue` 和当前校验结果。项目有多个出价口径或字段不匹配时，按该项目实页核对。 |

草稿命令停在弹层。用户只要求测试时，到这里即可。托管中准备提交时，先按下一节登记这笔决定，核对原标签、原项目和字段仍一致，原金额、待提交金额及生效方式也与收据一致。`confirmEnabled` 表示当前页面允许确认。只有本次 `dispatch` 返回 `proceed: true` 后，才点击脚本返回的 `confirmSelector` 一次。它仅供本次仍打开的弹层使用。切换标签、项目或重开弹层后须重新定位。遇到校验提示时按原文处理。成功提交后刷新回读，试填结果记为草稿。

## 登记、执行、回读

1. 依据本场的新增付费次数、每单成本和当前对象所起的作用，决定具体目标。对尚无首单的广告，同时核对回传更新时间、近期展现与点击。首单成本线触发复评。记录目标对象、改动理由和下次复评依据。项目金额直接取实页旧值，预算周期或出价口径按原标签记入 `--field-label`。每笔收据对应一个字段。需要同时调整预算和出价时，分别核实两个字段的旧值、目标值和提交结果。
2. 在本支持组件目录执行 `prepare`。`--round` 填本次决定所依据的采样轮次 ID，`--key` 绑定本轮、完整户号、项目 ID、素材 ID（如有）和字段。同一决定重试沿用原键。开关用 `on` 或 `off`，金额传元，不含千分位。原预算明确显示不限时，旧值可用 `unlimited`。目标金额须在本场该项目、该字段明确登记的有限范围内。调用方核对金额周期及计价口径。原值已等于目标时，收据记为 `skipped`。

   ```sh
   python3 scripts/action_log.py prepare --session "$session" --key "$key" --round "$round_id" \
     --account "$account" --project "$project" --field bid --field-label "$field_label" \
     --old "$old" --new "$target" --reason "$reason"
   ```

   素材开关使用 `--field material-switch --material "$material_id"`。本户同一项目的前后两个有效采样点都须有唯一匹配的完整素材 ID。固定直播间画面须在两个采样点都唯一匹配该项目的无 ID「直播间画面」行，收据用 `live`。广告开关使用 `--field project-switch`。可用 `python3 scripts/action_log.py list --session "$session" --open` 恢复待办。

3. 在**第一次可能生效的网页动作之前**，再按原户、原行、原字段读取实时值，执行下面的命令。只有当次返回 `proceed: true` 才可操作。再次调用会返回 `false`。若旧值已变，收据记录跳过，按新数据重新判断。对于输入即保存的金额控件，在填写前完成这一步。

   ```sh
   set -- --account "$page_account_id" --project "$page_project_id" --field "$page_field"
   if [ "$page_field" = material-switch ]; then set -- "$@" --material "$page_material_id"; fi
   python3 scripts/action_log.py dispatch --session "$session" --key "$key" "$@" --observed "$live_old"
   ```

   从当前页面填写上述户号、项目 ID、字段和素材 ID。账本在发放许可时比对实页对象与原收据，再次核对字段授权、项目归属、当前金额范围和原收据的轮次。常规托管在同一轮对同一对象、同一字段只发放一次许可，换键或进程重启后仍按原键回读。若未发放许可且原轮次已过期、缺户或已被新轮次替代，按原键用 `finish --status skipped --note "$reason"` 结束仍为 `prepared` 的决定。取得有效新轮次并重新判断后用新键登记。已有 `dispatched` 或 `uncertain` 记录时按原键回读。

4. 开关可用且仍处于确认的旧状态时，点击该行的外层开关一次。日预算和出价沿用本次已校验的草稿，核对实际字段、金额、单位、生效方式和对应收据，点击原编辑面板的「确定」一次。其他金额控件依其实页的保存方式操作。若有其他人的未保存改动、只读或多个无法区分的字段，保留页面并记录原因。
5. 等待平台响应，返回或刷新本次专用管理页，按同一户号、项目 ID、素材 ID 和字段复读实际值。复核金额时核对预算周期或出价口径，必要时重开对应编辑面板。目标值与刷新后回读值一致，才完成这一笔，并向用户列出原值、实测新值和原因。

   ```sh
   # 从刷新后的实页重新读取对象、字段及实测值。
   set -- --account "$page_account_id" --project "$page_project_id" --field "$page_field"
   if [ "$page_field" = material-switch ]; then set -- "$@" --material "$page_material_id"; fi
   python3 scripts/action_log.py finish --session "$session" --key "$key" "$@" \
     --status verified --observed "$live_value"
   ```

已 `dispatched` 的收据表示一次提交机会已发放，程序中断时要先核对实页。无法判明结果，记 `--status uncertain --note "$reason"`，保留原键。同一户号、项目、素材和字段在跨场次重试时也会命中待核实的收据。已经结束的场次可以补记原操作的回读结果。平台明确拒绝或用户另行改动时，用相同的完整实页对象参数，加上 `--status skipped --observed "$live_value" --note "$reason"` 结束原决定。遇到超时后依旧看见旧值而无明确结论时，保持 `uncertain`。收尾由持有本轮的 `round.mjs` 统一交回并保留广告标签。

## 收场停投

本场已有项目开关授权且用户发出「下播」或「停止投放」时，用 `python3 scripts/action_log.py stop-delivery --session "$session" --key "$stop_key"` 登记该指令，重试沿用同一键。场次进入收场后只能关闭本场清单上的项目。此操作按授权和页面开关实况执行，可省略 `--round`。只有回显 `["project-switch:off"]` 才继续。用户撤回时清除权限；重放旧键沿用撤回状态。已合法进入收场后，用户另发一条明确停投指令时，新键可恢复仅关闭项目的权限。保留交互进程和本户标签；若采集占用页面，先登记停投，待页面交出后逐户关停。

1. 对每个所选户按上面的无消耗筛选盘点办法核对全页及本场归属。先记下完整 ID，逐条定位这些项目。已关的记为已关。开启且控件可用的按 `prepare → dispatch → 实页关闭 → 刷新回读 → finish` 操作，字段用 `project-switch`、目标值用 `off`。关闭项目即可停该项目，保留素材原配置。
2. 操作后重新加载各户项目列表，清除筛选，复核所有页和新出现的项目。只有本场全部目标开关都明确为关，才能报告「本场广告已停投」。项目状态、消耗为零、直播间下播或本地场次结束都不能代替实页开关回读。仍开启、被平台禁用但未关、缺户或开关不明时，列明户号、项目和原因，保持收场状态继续核实。出现登录验证或人工控制时按既有交接流程恢复。
3. 读取本户最新的 `session.py inventory --session "$session" --account "$account" --show` 结果。在已接管且处于今天、无筛选、空搜索的同一智擎项目页上，调用[全量项目开关采集器](../../oceanengine-ad-monitor-egolite/scripts/project-readback.mjs)。下面的 `skillDir` 为本支持组件的绝对路径，`inventory` 为该户清单命令的 JSON，`timeZone` 取本场配置。共享户中有明确他场归属的项目时，将已逐个确认的 ID 传入 `otherProjectIds`。发现归属待核的项目时先查清归属，本场新项目要补入清单并按新版本重新扫描。

   ```js
   const { pathToFileURL } = await import('node:url');
   const { resolve } = await import('node:path');
   const source = resolve(skillDir, '../oceanengine-ad-monitor-egolite/scripts/project-readback.mjs');
   const { captureProjectReadback } = await import(pathToFileURL(source).href);
   const packet = await captureProjectReadback(page, {
     accountId: inventory.accountId, revision: inventory.revision,
     projectIds: Object.keys(inventory.projectLimitsFen), timeZone, otherProjectIds: []
   });
   ```

4. 将 `JSON.stringify(packet)` 的原文送入 `python3 scripts/session.py readback --session "$session" --account "$account"` 的标准输入。报文包含 `accountId`、清单版本、扫描开始时间、是否完整、各项目开关、待核 ID 及回读依据。多页结果需要两次独立刷新扫描一致。各户的结果代表各自的核验时段，平台外部后续改动需要再次回读。
5. 用 `python3 scripts/session.py settlement --session "$session"` 检查各户的回读与待核收据。全部目标经最新完整回读确认关闭后，运行 `python3 scripts/session.py end --session "$session" --outcome verified_stopped`，并向交互进程写 `finish` 交回浏览器。若用户明确接手，运行 `python3 scripts/session.py end --session "$session" --outcome handed_off --reason "$reason"`。汇报各户实际开关、未核实项及最后一次有平台时间的成本。
