# 智擎版项目和素材

从受控空间找到本户管理页，核对 `https://ad.oceanengine.com`、`aadvid` 和页面顶栏户号。按当前页码和完整项目 ID 找到唯一项目行。有其他采集或托管进程在用同一标签时，等它交出页面操作权；用户已接管时停下写入。

## 预算、出价

在「投放调控」目录运行[金额草稿脚本](../../../support/oceanengine-ad-monitor-egolite-02e/scripts/amount-draft.mjs)。`$space_id`、`$page_label` 取本次已受控空间和标签的实际值。项目跨页时加 `--project-page` 与核实的页码。下面的命令只填写数字金额，金额单位为元。

```sh
node ../../support/oceanengine-ad-monitor-egolite-02e/scripts/amount-draft.mjs \
  --space-id "$space_id" --page "$page_label" --account "$account" \
  --project "$project" --field "$field" --old "$old" --value "$target"
```

用 `budget` 或 `bid` 选择字段。省略 `--value` 只打开并读取编辑框。预算核实为项目日预算、指定预算、原有生效方式。出价核实同一优化事件、出价口径和原值。独立的风险提示仅用于进入编辑面板。读回 `fieldLabel`、`oldValue`、`draftValue`、`effectiveMode`、`confirmEnabled` 和 `validationMessage`。遇到其他层级的共享金额、不可编辑项、要求切换预算模式或调整优化目标时停止这笔变更。

试填在此结束。真实调整须在原户、原项目和原弹层再次核对金额、口径、生效方式与收据；只有当前 `dispatch` 给出 `proceed: true`，才在原标签点击这次草稿返回的 `confirmSelector` 一次。页面重新打开或对象切换后原选择器就不能作为提交依据。按显示的生效时间核实，次日生效的计划在可验证前保留待核状态。

## 广告与素材开关

- **广告**在智擎项目表用 `.oc-promotion-product-adinfo-id-wrap` 匹配完整 ID，核对名称，找同行 `td.td-switch`。开关值与平台显示的“投放中 / 未投放”分别读取。
- **素材**在已核实项目打开「素材」，核对抽屉项目 ID。用完整素材 ID 和名称定位素材表唯一行，在同行找开关。固定「直播间画面」须在这个项目内唯一，对应收据素材标识为 `live`。
- 两类开关都只在已确定的行内匹配 `td.td-switch [data-auto-id="oc-switch"] .ovui-switch[data-e2e="switch"]`。判断开启、关闭和禁用标记见[实测控件说明](../../../support/oceanengine-ad-monitor-egolite/references/zhiqing-controls.md#广告和素材开关)。字段用 `on` 或 `off`。已是目标值则登记实测值。可用且仍是预期旧值时，领取本次提交许可，点该行外层开关一次。重新加载本户项目页，必要时重新进入同一项目的素材抽屉按 ID 回读。
