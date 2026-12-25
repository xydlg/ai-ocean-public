# 智擎通投已有项目 · 基础定向与单条视频

适用于智擎已有通投项目。进入编辑页前记录完整对象 ID、当前配置与状态。以下操作覆盖查看定向、预选单条视频及取消草稿。

## 修改基础定向的入口

1. 在「标准投放 → 通投」核对网址 `aadvid` 和顶栏户号。按完整项目 ID 找行并悬停，点该项目展开操作行的「编辑」。确认进入 `/ad/web/std/ad/update/<项目ID>` 的「编辑项目」页面。「发布项目」也会出现在已有项目编辑页，不能靠按钮名称识别新建或编辑。
2. 在「投放设置 → 其他设置 → 基础定向」读当前的「不限／自定义」。已选「自定义」时，旁边有「已自定义定向内容」摘要。点「编辑定向」打开标题为「设置定向」的抽屉。**平台提示，提交基础定向修改后，修改会同步到项目已有的定向溢价调控任务。** 评估变更范围时一并核对这些任务。
3. 在当前可见的 `.ovui-drawer` 内，按 `.oc-row-title` 定位地域、性别、年龄、自定义人群包、行为兴趣、过滤已转化用户、过滤自己粉丝、网络、手机价格、智能定向拓展。地域树加载后按名称及父子层级定位 `li.ovui-cascader-panel__selection-item[data-id]` 与行内复选框，另读地域类型。单选读 `input:checked`，年龄等多选读同组 `.ovui-checkbox-item--checked`。
4. 抽屉底部「取消」和「确定」分别是 `.oc-drawer-footer button[data-auto-id="cancel-button"]` 和 `button[data-auto-id="confirm-button"]`；外层项目编辑页另有「取消」「发布项目」。只核查时用抽屉「取消」退出。编辑页已有定向摘要可从 `.audience-summary-card .summary-item` 回读。本次未点抽屉「确定」或外层「发布项目」，两层确认的实际生效时点未实测。

## 给已有项目添加一条视频

| 入口 | 实页控件与核对方法 |
|---|---|
| 项目编辑页 | 在同一项目的「素材设置 → 自选素材 → 基础素材 → 添加视频」打开「我的视频」。入口为 `[data-e2e="Add_video"] button`。现有已选视频卡片为 `[data-e2e="Video__createMaterialSelected"]`，卡片显示完整 ID。 |
| 项目素材详情 | 项目列表点目标行的「素材」，核对抽屉顶部项目 ID，再进入「素材 → 视频&直播间画面 → 添加视频」。本次按钮为 `#std-drawer-add-material-btn a`，外层标记为 `[data-e2e="project_material_add"]`。此处直接从已发布项目详情打开选材器；底部「确定」是否立即挂入项目未经实测，查看时用「取消」。 |

两条入口的选材器均显示「我的视频」、搜索框「可搜索视频名称或ID」与独立底栏 `[data-e2e="createad_videoLib_footer"]`。在「我的视频」按完整新素材 ID 匹配 `[data-auto-id="create-material-card"][data-e2e="createad_myVideo__createMaterialList"]`。只预选目标卡片的 `.oc-create-material-card-select`，核对底栏本次选择数为 1。底栏分别有 `[data-e2e="createad_videoLib__createMaterialSubmitBar_cancel"] button` 和 `[data-e2e="createad_videoLib__createMaterialSubmitBar_submit"] button`。上限以当前入口回显为准。

选材前读原项目的视频数量与 ID 集。预选一个此前未挂入的素材后，核实本次选择数、唯一 ID 及「确定」状态。点「取消」后，回到编辑页复核原数量和 ID 集。素材详情与编辑页的可选上限分别按各自回显读取。

## 替换一条已有视频

在素材详情按旧视频完整 ID 定位该行。`[data-e2e="project_material_operation_action"]` 内可见「预览」「起量」「更多」，「更多」展开后仅有「换封面」「删除」。单选首列复选框后的工具栏有「开启、暂停、删除、素材起量、批量重命名、批量添加标签」，未见「替换视频」。该复选框旁的第二列 `td.td-switch` 是投放开关。

在项目编辑页悬停旧视频卡片，可见右上角 `.oc-create-material-card-close iconpark-icon[name="oc-icon-close-one"]` 和「换封面」。未点击叉号或删除，未验证移除的生效时点。若后续确需以新视频接替旧视频，应按同一项目分别核对新、旧素材 ID，先核实新 ID 已挂入且状态符合投放要求，再按该次授权处理旧 ID。不要把换封面、预选成功或点开选材器记作已替换。当前只实测到选材与取消，未验证一键替换或增删后的平台回读。
