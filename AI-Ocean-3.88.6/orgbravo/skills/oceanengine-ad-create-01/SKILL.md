---
name: oceanengine-ad-create-01
description: 创建广告 0.1。学习广告模板，按模板填写并核对智擎版项目或旧版项目、单元草稿。支持在智擎版已有通投项目下试填定向溢价任务，按明确创建指令提交并回列表核实结果。
metadata:
  version: "0.1"
---

# 创建广告 0.1

安装后，仓库根位于 `${CODEX_HOME:-$HOME/.codex}/oceanengine-project`。从该根目录的 `skills/oceanengine-ad-create-01/` 读取本文的相对链接和命令。

**智擎版定向溢价**。从指定通投项目的行菜单进入，核对人群、出价方式、任务出价、日预算和名称。学习时取消测试草稿，试填时保留草稿。用户明确要求提交时点一次「确定」，再到「查看数据」核对结果。照现有任务新建时，参见[操作路径、判重提示和列表核对](references/create-targeting-premium.md)。

**项目与单元复刻**。用[表单读取脚本](../../support/oceanengine-ad-replicate-egolite/scripts/read-form.mjs)采集设置，用[模板工具](../../support/oceanengine-ad-replicate-egolite/scripts/template.py)保存模板、比对目标页回读。具体命令见[复刻工具使用说明](../../support/oceanengine-ad-replicate-egolite/USAGE.md)，在该说明所在目录运行。模板和核对结果保存到用户工作区。

按目标版本查[两版新建表单的实页控件与路径](../../support/oceanengine-ad-replicate-egolite/references/create-controls.md)，其中记录了智擎版视频抽屉变体、旧版父项目选择页及真正的新建单元页。

- **学习模板**。按完整账户及对象 ID 读取来源配置，使用 `template.py learn` 保存。旧版按所属项目 ID 配对项目和单元。只要求学习时在本地模板处结束。
- **创建草稿**。在目标账户打开独立的新建页，按模板及用户指定的覆盖值回填。智擎版使用合并的项目表单。旧版先填项目、再填所属单元；若取得新项目 ID 必须提交，就停在项目草稿并保留待建单元模板。若用户已指定可用的既有父项目，可在该父项目下分别验证单元草稿。
- **核对结果**。从目标新建表单重新读取，使用 `template.py diff` 检查设置、素材及父子归属。交付模板、实际完成的层级、差异和平台校验提示。项目与单元复刻停在最终保存或发布前，未提交的对象标为草稿。
