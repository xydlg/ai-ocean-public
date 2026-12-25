# 回填已打开的新建表单

在同一 Ego Lite 任务空间中打开目标账户的新建页面，并完成影响字段的上游选择（如营销目的、场景、投放身份和出价策略）。记下空间编号、页面标签及页面顶部的投放账户 ID。

从支持组件目录 `support/oceanengine-ad-replicate-egolite/` 运行下列命令。示例变量使用本轮页面和用户指定的源模板，`--layer` 表示**模板来源层**。智擎版源为 `combined`，旧版的项目与单元分别为 `project`、`ad`。

```sh
node scripts/fill-draft.mjs --space-id "$space_id" --page "$page_label" --account "$account_id" \
  --template "$template_file" --layer combined --fields projectName,budget,bid \
  --set "projectName=$draft_name" --apply
```

直接使用模板时，来源版本和层级必须与当前新建页同时吻合。跨版本或跨层复刻时，先逐项核对目标控件的含义，并以 `--layer` 指定目标层，通过单独的 `--set` 写入已明确映射的值。`--set` 也可覆盖同版模板中的同名字段。省略 `--apply` 可只读查看原值、目标值和差异。

读取标题使用 `--fields titles`，要求模板已读全标题，并且目标页已展开等量可编辑标题框。脚本按页面顺序回填。缺少槽位时，通过当前表单内的「点击添加」或「添加标题」展开所需数量，再运行命令。

| 新建页面 | 支持的表单字段 |
|---|---|
| 智擎版项目 | `projectName`、`budget`、`bid`、`dailyDuration`、`productName`、`titles` |
| 旧版项目 | `projectName`、`budget`、`bid`、`dailyDuration` |
| 旧版单元（实页预览已核单元名、产品名） | `adName`、`productName`、`titles` |

预算和出价以元为单位，每日时长以小时为单位。仅填写本轮明确需要、且出现在当前表单的字段。脚本核对域名、账户 ID、新建路由、页面标题及表单操作区，逐项定位可写的输入框。选择定向、身份、素材和卡片图片需在已确认属于新建草稿的局部控件中完成。

旧版单元需额外提供 `--parent-project "$target_project_id"`。脚本只接受 `/superior/ads` 带唯一的 `is_create=1`、正确账户及父项目 ID，页面须显示「新建单元」和相同的所属项目 ID。新建页可预览单元名与产品名，并核实标题框。写入后回读及完整复刻仍待验证。[实页路径与样本](create-controls.md)

结果中的 `fields` 列出每项的 `actual`（回显）、`expected`（目标）、`matches`（值是否一致）和 `validation`（输入框原生约束、ARIA 及平台可见字段错误）。`ok: true` 要求本次指定的值相符并且回读时未发现这些字段的错误。预算框即使显示已输入的目标值，只要平台同时提示超过当前账户的建议预算上限，也会返回 `ok: false` 和原始错误文案。遇到错误或中断时，在同一标签查看现有值，按差异重跑。完成后继续用读表工具复核整个表单，在最终保存或发布前结束。

## 智擎版「我的视频」素材库

先识别当前可见抽屉类型。下述脚本支持 `createad_videoLib`。智擎版的 `createad_trialPlayLib` 分支已实测可按完整 ID 盘点，但现有脚本无法定位，见[两版控件记录](create-controls.md)。其他分支需核实当前抽屉的搜索、分页、局部按钮及返回草稿后的素材区域。

在新建项目的「自选素材」中打开「添加视频 → 我的视频」，使用覆盖状态完整的智擎模板。命令在当前筛选条件下逐页核对完整 ID；`--out` 指向本轮独立的本地 JSON 回执。省略 `--apply` 只盘点素材库。

```sh
node scripts/select-videos.mjs --space-id "$space_id" --page "$page_label" --account "$account_id" \
  --template "$template_file" --out "$receipt_file" --apply
```

脚本逐个勾选目标 ID，并核对每次勾选后的数量与状态。出现库内缺失、禁用、无法勾选、草稿含有模板外素材或抽屉已勾选其他视频时，保留现有表单，停在抽屉并列出涉及的 ID。只有全部目标均已在原草稿或抽屉中核实，才使用 `createad_videoLib_footer` 内素材选择底栏的局部「确定」。接受后再按新建表单上显示的完整素材 ID 核对。

部分视频会引出「裁剪优化」，平台说明确认后将替换账户通用封面。工具仅取消这个账户级裁剪，保留素材抽屉的勾选并报告实际表单数量。遇到其他弹窗则停下并记录提示。回执中的 `matchedInLibrary` 是库内匹配，`checkedInDrawer` 是抽屉勾选，`formIds` 是草稿中的实际视频。只有 `sameSet: true` 表示模板与草稿 ID 集合完全一致。退出状态非零时查看回执的 `blocked`、`error`、`missingFromForm` 和 `extraInForm`。

## 选择草稿中的配置项

在干净的新建页先复刻营销目的和场景，然后应用本版本、层级实际展示的其他选项。该工具仅识别配置卡片、单选项，以及切换上游选项时网页明确提示的局部确认。

```sh
node scripts/pick-options.mjs --space-id "$space_id" --page "$page_label" --account "$account_id" \
  --template "$template_file" --layer project --fields marketingPurpose,marketingScene,marketingProduct,deliveryCarrier --apply
```

智擎版使用 `--layer combined`。可分别处理 `bidStrategy,schedule,timeSlots,interests,gender,customAudience,followerFilter,targetingExpansion,devicePrice`，仅传入已核实且当前项目需要的字段。出现不匹配或平台禁用时命令会停在该字段。省略 `--apply` 仅检查当前状态。

旧版事件资产已核实时，项目模板同时填写 `optimizationGoal` 和 `eventAssetName`。在新建控件就绪后，用 `--fields optimizationGoal` 单独运行选项工具。它同时匹配下拉同一行的目标与事件资产，写入后再次打开列表，检查唯一的已选行。没有唯一匹配就停下。
