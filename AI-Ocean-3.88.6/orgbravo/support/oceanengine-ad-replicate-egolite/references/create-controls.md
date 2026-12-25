# 巨量引擎通投广告新建控件

下表两版控件的实页核对均来自「销售线索 → 直播」场景。其他营销目的或场景用 Ego Lite 在目标账户核对实际表单。网址中的 `uuid`、`cascade_id` 和控件编号取当前页面。

## 智擎版

| 阶段 | 实页路径与定位 | 核对依据 |
|---|---|---|
| 来源与新建 | 标准投放 → 通投。按完整项目 ID 找同行「编辑」，进入 `/ad/web/std/ad/update/<项目ID>`。列表工具栏的「新建项目」进入 `/ad/web/std/ad/create`，带目标 `aadvid` 和 `campaign_type=1` | 新建页可能出现「观察到有未发布的项目信息，是否继续编辑？」。实际续填前先核对草稿属于本笔任务。 |
| 投放标的与策略 | 营销目的 → 营销场景 → 投放身份（完整抖音号）→ 优化目标 → 右侧「投放标的查重」→ 排期预算与出价 | 在「竞价策略」内读选中和禁用状态。本例「稳定成本」为 `createproject_flowcontrolmode_0`，悬停实读「已有同投放标的的稳定成本项目，不支持重复创建」。右侧查重区域也有「稳定成本」文字。 |
| 日期、金额和定向 | 排期预算与出价内读投放时间、投放时段、每日投放时长、策略、日预算及适用的出价。其他设置 → 基础定向 → 自定义 → 编辑定向 | 金额同时读字段错误。定向抽屉实见地域划分、地域类型、年龄、性别、行为兴趣、网络、手机价格。查看后用抽屉的「取消」返回；实际应用后核表单摘要。[定向细则](targeting.md) |
| 素材入口 | 素材设置 → 添加素材 → 自选素材 → 基础素材 → 添加视频（`createad_trialPlayLibAdd_video`）→ 我的视频。相邻为「添加图文」 | 本样本显示「直播间画面」必选，同时启用了自选素材。视频、图文分别显示数量。草稿两项均为 0 时，基础素材区域提示「请至少选择一个素材」。 |
| 搜索、分页与抽屉底栏 | 可见抽屉 `.std-video-lib-drawer[data-e2e="createad_trialPlayLib"]`；搜索框「可搜索视频名称或ID」；分页 `createad_myVideo__createMaterialList_pagination_group`；底栏 `createad_trialPlayLib_footer`；局部确认 `createad_trialPlayLib__createMaterialSubmitBar_submit` | 逐页按完整 ID 核对模板素材。现有 `select-videos.mjs` 只定位 `createad_videoLib`。当前变体已核实查找、翻页和取消，应用后的草稿回读待验。 |
| 文案、卡片与终点 | 标题组 `createad_creativeTitles`，主图 `createad_productImg`，卖点 `createad_productSelling__createRecommendTag`，行动号召 `createad_actionText__createRecommendTag`。第三方监测链接 → 项目名称 →「发布项目」 | 标题核原文和数量，主图核资源标识，视频核草稿中的完整 ID。取消影响通用封面的裁剪后，抽屉预选素材可能没有写入表单。 |

## 旧版

| 阶段 | 实页路径与定位 | 核对依据 |
|---|---|---|
| 来源 | 竞价投放 → 通投 → 项目或单元。管理路由分别为 `/promotion/promote-manage/project`、`/promotion/promote-manage/ad`；页签 `page_tab_project`、`page_tab_promotion`。按完整对象 ID 点同行「编辑」 | 编辑路由分别为 `/superior/create-project` 和 `/superior/ads`，带 `is_update=1`。核对单元的所属项目及素材覆盖。 |
| 新建项目与归因 | 项目 → 新建项目（`promotion_project_create`）→ `/superior/create-project`，带目标 `aadvid` 与 `is_create=1`。营销目的 → 销售线索 → 直播 → 无产品 → 自研落地页 → 优化目标 | 空白表单切换目的时可能提示清空内容。目标菜单有「优化目标名称、事件资产名称、事件资产类型」三列，同名目标须在同一行核实唯一事件资产。 |
| 项目下游 | 受众倾向与过滤 → 排期与预算出价 → 监测链接 → 项目名称。预算输入 `createproject_adbudget_input_component`、出价区域 `createproject_adBid`、名称区域 `createproject_projectname` | 「保存并新建单元」「保存并关闭」都会提交。新建项目取得实际 ID 后才能验证其下创建的单元归属。 |
| 选择父项目 | 单元 → 新建单元 → 选择已有项目。当前仍为 `/superior/create-project` 且有 `is_select=1`。在「已有项目」搜索，按完整 ID 选行，核右侧营销目的、场景，再点「下一步」 | 容量不足时可提示「该项目下的单元数量已满，请更换其他项目或者新建项目进行操作」。按授权的父项目确认容量和归属。 |
| 真正的新建单元 | `/superior/ads` 带 `is_create=1`、`aadvid`、`project_id`。核页面「新建单元」与「所属项目」完整 ID。投放身份 → 素材形式 → 添加素材和标题 → 产品信息 → 创意组件 → 来源、评论、品牌、行业、单元名称 | 实见 `createad_selectIesAccount`、`createad_creativeTitles`、`createad_productName`、`createad_productImg`、`createad_source`、`createad_comment`、`createad_cdpBrand`、`createad_yuntuCategory`、`createad_adName`。使用 `fill-draft.mjs` 只读预览，核实了单元名与产品名的原值和模板目标值。 |
| 单元素材与终点 | 视频+图文素材 → 添加视频（`createad_materialSelectedAdd_video`）→ 我的视频。此处抽屉为 `createad_videoLib`，底栏为 `createad_videoLib_footer`。单元表单最终按钮为「保存并关闭」（`createad_save_confirm`） | 检查本次视频、图文及选择器自身的数量上限。点抽屉「取消」可退出，填写后的完整回读、正式保存及父子关系回查仍待验证。 |

验收时同时检查指定账户、适用必填项、父子归属、素材完整 ID 和平台校验原文。`template.py diff` 的 `accountStatus` 比对目标页地址户号与页面可见户号，并检查取证标记。操作者还须把页面完整户号与本次指定的目标户号核对，再逐项复核页面警告。
