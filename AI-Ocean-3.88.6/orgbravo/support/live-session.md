# 实际直播场次的只读记录

1.01 已有的两版采样可以核对下列平台控件和读数。已有实页记录与采样输出缺少稳定主播身份、完整直播场次 ID 和实际起止时间的组合。

| 页面 | 已记录的只读取数 |
| --- | --- |
| 标准版通投单元及详情 | 单元与所属项目 ID、单元开关、消耗、直播漏斗和「直播间画面」素材形式。[标准版控件](oceanengine-ad-monitor-egolite-03e/references/legacy-controls.md) |
| 智擎版通投项目及素材抽屉 | 项目 ID、项目和素材开关、消耗、直播漏斗、可见的列表更新时间及「直播间画面」固定素材行。[智擎版控件](oceanengine-ad-monitor-egolite/references/zhiqing-controls.md) |

这个接口供场次数据接入方使用。运营在绑定页维护主播名称和广告户即可。接入方可以通过看板现有的本机 `/api/anchor` 接口，用 `platformAnchorId` 关联已核实的平台身份。日常编辑主播时，已有的身份映射会保留。

由已授权的直播平台记录器提供实际场次时，可以为看板设定 `AI_OCEAN_101_LIVE_SESSION_FILE`。使用该本机用户拥有的普通文件，权限为 `0600` 或 `0400`，路径需为绝对路径。记录器在同一目录写好新文件后原子替换。文件上限为 1 MiB，每份快照至多 4,096 条。看板在正常浏览器采样时只读该文件，并重新核对本户目录授权。

```sh
AI_OCEAN_101_LIVE_SESSION_FILE=/absolute/path/verified-live-sessions.json node src/simple/server.mjs
```

下面是一份合成记录。记录器须从已授权的来源保留这些字段及户归属。

```json
{
  "version": 1,
  "records": [
    {
      "company": "orgalpha",
      "accountId": "700000000000000001",
      "anchorIdentity": "douyin:example_actor_12",
      "platformSessionId": "7000000000000000001",
      "startedAt": 1711929600000,
      "endedAt": null,
      "platformAt": 1711930800000
    }
  ]
}
```

| 字段 | 口径 |
| --- | --- |
| `company`、`accountId` | 本轮授权目录核对的企业和完整数字广告户号。企业值为 `orgalpha` 或 `orgbravo`。户号使用字符串。 |
| `anchorIdentity`、`platformSessionId` | 平台稳定主播标识和单次直播的完整场次 ID。保持原字符串。`anchorIdentity` 须与看板为该主播登记的 `platformAnchorId` 完全相同。允许字母、数字、下划线、连字符、点和冒号，以字母或数字开头，最长 180 字符。 |
| `startedAt`、`endedAt` | 平台真实开播、下播时间，使用 UTC epoch 毫秒整数。只有来源确认当时仍在直播，才填写 `endedAt: null`。 |
| `platformAt` | 平台确认这条直播状态的时间，使用 UTC epoch 毫秒整数。在看板消费证据时须处于最近 6 分钟内，且不得晚于帧完成时间。文件更新时间和广告报表更新时间无法作为该时间。 |

一份快照每户应聚焦同一个场次。同场的重复观测可以任意排序，身份、实际开播时间及已确认的下播时间应一致。主播的绑定户已因日报消耗增长开场时，覆盖该次增长读数时刻的可信平台记录可以确认同一场，并校正起止时间。平台记录缺失时，看板仍按消耗分场。所有绑定户的 API 日报共同显示连续停耗至少 10 分钟后，下一笔新增消耗计入下一场。运营也可在主播行人工登记开下播。两个场次或其边界冲突时，请核对开下播。主播从上一场切换到下一场时，记录器需要让看板读到上一场的明确下播记录。下一场有自己的 ID 和真实开播时间。当次采样依据北京时间统计，实际场次可以跨越北京时间午夜。
