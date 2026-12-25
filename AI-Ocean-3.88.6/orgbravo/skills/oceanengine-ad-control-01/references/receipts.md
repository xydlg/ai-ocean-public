# 一笔调控的授权与收据

以下命令在本 skill 目录执行。收据脚本只读写本地账本，生效操作在已核实的智擎页面完成。只有用户明确要求改动或本场已有对应授权才进入提交流程。

## 单笔指令

对用户指定的每个对象和字段，使用[单笔收据入口](../scripts/single_action.py)。`$key` 是本次指令的稳定业务键，可以用原始请求 ID 加动作序号。重试、回读和恢复共用这个键，保留第一次确认的旧值和目标。一个新键对应一个新决定。

用数组 `obj` 固定本次对象，`field` 选 `budget`、`bid`、`project-switch`、`material-switch`、`premium-task-switch` 或 `premium-task-percent`。`$anchor` 沿用本次已核实的主播或户名。下面为 zsh 示例。金额以元计并附字段口径，开关传 `on` 或 `off`。溢价增幅按页面百分数填写，`--old 5 --new 10` 表示从 5% 调至 10%，刷新回读后传 `--observed 10`。素材和溢价任务分别绑定各自的完整 ID。

```zsh
obj=(--account "$account" --project "$project" --field "$field")
label=()
if [[ "$field" == material-switch ]]; then obj+=(--material "$material"); fi
if [[ "$field" == premium-task-switch || "$field" == premium-task-percent ]]; then obj+=(--task "$task_id"); fi
if [[ "$field" == budget || "$field" == bid ]]; then label=(--field-label "$field_label"); fi
python3 scripts/single_action.py prepare --key "$key" --anchor "$anchor" "${obj[@]}" "${label[@]}" \
  --old "$old" --new "$target" --reason "$reason"
```

准备时核对返回的完整对象、`oldValue`、`newValue` 和状态。相同值返回 `skipped`。执行前再从原页面读取实时状态或原金额，目标及审批范围仍有效才申请一次提交。返回 `proceed: true` 才可执行一次网页确认或点击。

```zsh
python3 scripts/single_action.py dispatch --key "$key" "${obj[@]}" --observed "$live_old"
```

刷新并回读目标字段后，若实测值符合目标则结案。键和完整对象随每次回读传入。若用户撤回且确认尚未提交，用 `--status skipped --note "$reason"`。已发放许可而网页结果未知时用 `--status uncertain --note "$reason"`。保留原键核对项目操作日志和实页；出现明确拒绝且回读非目标值时才用 `skipped` 加实测值和理由。

```zsh
python3 scripts/single_action.py finish --key "$key" "${obj[@]}" --status verified --observed "$live_value"
python3 scripts/single_action.py inspect --key "$key"
```

## 有效的已授权场次

已授权场次使用[场次收据脚本](../../../support/oceanengine-ad-monitor-egolite-02e/scripts/action_log.py)。先按[本场项目清单与金额范围](../../../support/oceanengine-ad-monitor-egolite-02e/references/live-actions.md#找到这一轮的对象)逐户登记已核实项目，预算、出价分别填写该项目获得授权的金额范围。普通决策用 `--round` 绑定本场最新、有效且覆盖目标项目的轮次。派发和带实测值的结案都要从当前页面取得户号、项目 ID、字段及对应素材 ID。派发时账本同时重查当前权限、清单、范围、轮次及旧值。溢价任务的开关与百分比调整走上述单笔入口。

```zsh
receipt=../../support/oceanengine-ad-monitor-egolite-02e/scripts/action_log.py
python3 "$receipt" scope --session "$session"
python3 "$receipt" prepare --session "$session" --key "$key" --round "$round_id" "${obj[@]}" "${label[@]}" \
  --old "$old" --new "$target" --reason "$reason"
page_obj=(--account "$page_account_id" --project "$page_project_id" --field "$page_field")
if [[ "$page_field" == material-switch ]]; then page_obj+=(--material "$page_material_id"); fi
python3 "$receipt" dispatch --session "$session" --key "$key" "${page_obj[@]}" --observed "$live_old"
```

每一步按返回值推进；`scope` 省略 `--allow` 是查询。回读结案和恢复时使用以下命令。单笔与场次入口复用同一动作账本，已有待核实收据会阻止同一户、同一项目、同一素材、同一字段再提交。遇到这种提示时，按原场次和键核实前一笔。

若 `dispatch` 拒绝已过期的 `prepared` 决定，先以原键记录 `skipped` 及原因，再基于有效观测重新决策。若收据已为 `dispatched` 或 `uncertain`，用原键恢复回读。同一对象和字段本轮一旦取得过许可，核实后也须等到下一有效轮次才能再次自动调节。自动素材开关还须在同户同项目的前后两个采样点都找到唯一的目标素材。收到明确停投指令时按[收场停投](../../../support/oceanengine-ad-monitor-egolite-02e/references/live-actions.md#收场停投)登记独立的仅关权限，此时可在没有有效业绩轮次的情况下关闭清单内的项目。

```zsh
# 刷新后重新从本次回读的页面取得这组变量。
page_obj=(--account "$page_account_id" --project "$page_project_id" --field "$page_field")
if [[ "$page_field" == material-switch ]]; then page_obj+=(--material "$page_material_id"); fi
python3 "$receipt" finish --session "$session" --key "$key" "${page_obj[@]}" --status verified --observed "$live_value"
python3 "$receipt" list --session "$session" --open
```
