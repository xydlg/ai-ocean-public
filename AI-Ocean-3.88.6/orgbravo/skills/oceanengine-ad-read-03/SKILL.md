---
name: oceanengine-ad-read-03
description: 投放取数 0.3。按企业通过只读 API 获取授权广告账户、账户日报及广告、素材的消耗、展示、点击和平台转化明细。用 ego lite 获取当天的通投广告、素材、直播五维四率及设置现值。旧版读单元，智擎版读项目。
metadata:
  version: "0.3"
---

# 投放取数 0.3

## API 数据获取 · 企业报表

按本次确认的公司选择固定 HTTPS 前缀 `https://center.example.invalid/bridge/public/api/oceanengine/v2/{company}`，企业甲用 `orgalpha`，企业乙用 `orgbravo`。使用完整投放户号和北京时间自然日。用 `GET /accounts` 核对本公司授权户，`GET /daily` 查账户日报，`GET /details` 查广告或素材并传 `level=ad|material` 和页码，`GET /ad-switches` 查指定广告开关。AI 专用 Bearer 从私有文件 `~/.config/ai-ocean-public/orgalpha-report.env` 读取。当前公司、户号或本次数据无法核实时，停止该项读取或自动判断并报告缺口。只输出业务数据。[企业 HTTPS 调用方式](../../docs/统一只读接口.md#企业-https-查询)

- 看板的「智擎版」传 `edition=standard`，日报和项目使用 `STD_BASIC_DATA`，素材使用 `STD_MATERIAL_DATA`。
- 看板的「标准版」对应原营销升级版，传 `edition=marketing`，日报和单元使用 `BASIC_DATA`，素材使用 `MATERIAL_DATA`。
- 需要两版时，对同户同日分别发送两组单版请求。逐版列出日期、账户指标及广告、素材的实际覆盖，保留成功结果和失败位置。省略版本时，日报按标准版 `BASIC_DATA` 返回。跨版本不做合计。

「API 数据获取」用于查询和页面刷新。需要按场次持续取数时，在「新建投放」保存排期。看板从保存时刻起检查所有绑定户的两版广告，某户有广告开启就读取该户数据，到排期结束停止。授权 AI 分析或调控时，在「直播投流台」切换整场模式。旧版独立 API 场次仍按原有分享授权读取。

下列 CLI 命令在本技能目录运行，`company` 是本次确认的企业标识。CLI 读取同一份 HTTPS 配置。运行环境中的旧 `OE_GRANT_FILE` 和 `OE_ACCESS_TOKEN` 应清除。[CLI 配置和返回字段](../../docs/统一只读接口.md#ai-ocean-cli)

- 仅给工作台、组织或账户名称时，先运行 `node ../../src/cli.mjs api-accounts --company "$company"`。从该企业的 `advertisers` 匹配本次目标，名称有多解时核对完整户号。
- 已知广告账户时，运行 `node ../../src/cli.mjs api-daily --company "$company"`，从标准输入传入 JSON 对象，如 `{"advertiserId":"10001","startDate":"2026-11-23","endDate":"2026-11-29","edition":"standard"}`。将示例户号、日期和版本换成本次查询值。省略 `edition` 时读取标准版 `BASIC_DATA`。
- 按返回的日期展示明细及区间合计，消耗由分换算为元，转化数沿用平台 `convert_cnt`。空日期保留为未返回。需要预算、出价、付费次数或广告与素材归属关系时，按下文相应平台入口取数。

## 浏览器自动化 · 页面取数

沿用用户选定的主播、完整数字字符串户号和客户端 IANA 时区。按该户投放管理页选版本：巨量引擎 `/promotion/promote-manage/project` 或 `/promotion/promote-manage/ad` 走旧版，`/ad/web/std/manage` 走智擎版。链接与选户不一致时先核对。若只给主播名，先用本场已确认的账户和版本，无法唯一确定再问。请求两版时独立读取、分别汇报。

开始浏览器工作前运行 `ego-browser skill` 获取本机指引。每次采集只进入所选户的管理页，可调整查询日期、筛选、排序及广告列表的自定义展示列，查看分页及详情。预算、出价、广告及素材开关只读现值。用户只要求查看时，流程止于数据和汇报。

安装后，仓库根位于 `${CODEX_HOME:-$HOME/.codex}/oceanengine-project`。从该根目录的 `skills/oceanengine-ad-read-03/` 读取本文的相对链接和命令。下列命令均在本技能目录运行。`account_id` 为完整户号，`anchor` 为主播名称，`time_zone` 为客户端时区，`output_dir` 为本次报告目录的绝对路径。

## 旧版 · 单元及素材

运行[旧版单次采集入口](../../support/oceanengine-ad-monitor-egolite-03e/scripts/take-once.mjs)，读取结果中的 `reportPath`，按报告内的单元和素材展示。

```sh
node ../../support/oceanengine-ad-monitor-egolite-03e/scripts/take-once.mjs \
  --funnel --account "$account_id" --name "$anchor" --timezone "$time_zone" --output-dir "$output_dir"
```

复用已核对的本户空间时加 `--space "$space_id"`。工作区已交给用户时，等用户明确交回，才加 `--resume`。Markdown 显示列表首页更新时间及各单元素材读取时间。若需原始数据或检查跨页平台更新时间，在本户受控标签直接调用[旧版采集器](../../support/oceanengine-ad-monitor-egolite-03e/scripts/read-legacy.mjs)的 `readLegacyRound(page, { accountId, timeZone, includeAllMaterials: true, includeFunnel: true })`，用这一轮的 `listUpdates` 汇报。

定位「竞价投放 → 通投 → 单元」，核对当天、状态不限和「消耗 ≥ 0.1 元」。逐条按完整单元 ID 找行，点**单元名称**，核对抽屉的单元 ID 和日期，再读基础素材表。项目预算、单元预算、项目出价和单元出价分别列出。账户栏日消耗 `accountSpend` 与筛选列表汇总 `summary` 各自标明来源。[旧版控件与实测范围](../../support/oceanengine-ad-monitor-egolite-03e/references/legacy-controls.md)

## 智擎版 · 项目及素材

运行[智擎版单轮读取入口](../../support/oceanengine-ad-monitor-egolite/scripts/monitor.mjs)。它核对账户、读取项目及入选素材，结束后交回本户页面。输出 JSON 的 `projects` 含明细，生成报告时可使用 `presentation.path`；只要原始数据可省略 `--directory`。

```sh
node ../../support/oceanengine-ad-monitor-egolite/scripts/monitor.mjs \
  --funnel --account-id "$account_id" --anchor "$anchor" --version-label 智擎版 \
  --time-zone "$time_zone" --directory "$output_dir"
```

定位「标准投放 → 通投」，核对当天、项目状态不限和「项目消耗 ≥ 0.1 元」。按完整项目 ID 找行，点同行的**素材**入口，再核对抽屉的项目 ID、日期和分页。恢复已确认的本户工作区用 `--space-id "$space_id"`，用户手动交回后才加 `--resume-control`。以程序方式读取一户可调用同一模块的 `readReportRound({ accountId, anchor, versionLabel: '智擎版', timeZone, funnel: true })`。

智擎版登记账户、设置主播成本标准、只读循环与测速时，按[采集工具使用说明](../../support/oceanengine-ad-monitor-egolite/USAGE.md)调用相应脚本。

## 广告五维四率

本技能每次取数按上面的入口启用 `--funnel`。在本户当天的广告列表先检查表头，缺列时打开该列表的自定义列，保留原勾选、补选口径匹配的字段并回读表头。平台没有可补选项时关闭弹窗，继续读取广告和素材。用户明确要求保留显示设置时，遵照该要求执行。

五级人数依次为直播间曝光人数、进入直播间人数、商品曝光人数、商品点击人数、付款成交人数。进房率、商品曝光率、商品点击率、点击支付率优先读对应平台列，缺比率列时用同一广告行的相邻两级人数计算，分母为零或人数缺失时留空。广告展示数、直播间观看数（进房次数）、组件点击数和付费次数分别保留原口径。

本轮 `funnelColumns` 记录可读列、平台缺列、补选列及可推算比率。各广告的 `funnel` 中人数为整数，比率为小数，未取得的值为 `null`。按当轮账户回读汇报，区分平台缺列与已显示列暂无数值。数据概览和素材表有独立列设置，沿用各自既有配置。

## 浏览器采样的展示口径

每个单元或项目先横排列出开关、预算、出价、消耗、展现、点击、付费次数，紧跟该广告自己的素材。广告总消耗只按广告层级加总。每单成本用同口径消耗除以平台付费次数，零次显示「暂无」。素材行分别显示名称、消耗、展现、点击、付费次数及素材自己的开关状态。缺失记「未记录」，实测零值写 0。

默认按广告内消耗降序展示消耗 **> 100 元** 或付费次数 **> 0** 的去重素材。旧版要求“完整素材”时，用 `units[].material.allRows` 展示每个入选单元的全部素材明细；仅直播间画面时说明平台只给素材形式。若用户还要零消耗广告，应说明这次业绩采集只覆盖当日消耗 ≥ 0.1 元的单元或项目。智擎版提供 `projects[].materials` 入选明细和 `materialCount`，须标明两者覆盖范围。报告注明数据日期及可用的平台更新时间；旧版跨页读到不同的 `listUpdates` 时分别保留，各单元素材有自己的 `readAt`。
