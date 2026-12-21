# 账号评分规格

- 本文件只定义评分边界；公式、样本分类、TTFT、语义探活失败、冷却联动和优先级计划唯一见
  [上游与调度](../../skills/api2business/references/upstream-scheduling.md)。
- 账号质量分、池级综合分和优先级排序分是三个独立结果；报告必须说明作用域、样本时间窗、
  探活是否纳入以及滚动或即时口径。
- 池级综合分必须显示自身采样时间和陈旧状态；页面快照时间不能替代评分采样时间。
  - 刷新终态与性能边界见上述调度参考。
- 账号级评分可以使用该账号的专用探活样本；池级综合质量排除内部 monitor 和
  `api2business-probe-*` 探活流量。两层结果不能互相替代。
- 客户自己的余额不足属于 `customer-billing`，不能降低账号质量、切号失败率、TTFT 或池级
  综合分；没有账号归属的客户错误也不能扣到任一账号。
- 成本缺失、余额失败保留和共享钱包投影分别由上述调度参考与
  [额度监控](../../skills/api2business/references/quota-monitoring.md) 定义；本规格不复制
  第二套缺失数据或缓存状态机。
- 自动优先级调度按作用域功能开关独立运行，计划生成、写入和回读分开验收。
  - 所有模型指纹采集，包括自动、手动、灰度、补采和复测，都必须使用带缓存的流式请求。
    复用完整固定缓存前缀和稳定缓存键，挑战内容放在前缀之后。禁止裸请求、非流式及降级重试。
    上游可能把无缓存或非流式批量请求判为蒸馏攻击，导致封号。
    分别记录请求缓存配置和上游返回的真实命中。未报告不能当作命中。
    只在上游允许的探测范围内采集。
  - Codex 动态调度和账号分采用[自动指纹与糖果题双评分](../../skills/api2business/references/upstream-scheduling.md#自动指纹与糖果题双评分)。
  - Codex 糖果题的最低通过次数只约束动态提档。账号继续保留调度和探活资格，
    计数与尾档见[糖果题提档](../../skills/api2business/references/upstream-scheduling.md#糖果题提档)。
    计划、原生写回与流量归属分开核对，见[调度发布复验](../../skills/api2business/references/upstream-scheduling.md#调度发布复验)。
  - 查询预算与保持评分语义的性能验收见
    [评分查询性能与自动调度](../../skills/api2business/references/upstream-scheduling.md#评分查询性能与自动调度)。
- 零样本账号的暖启动均值、最低档排除和 `150` 空池回退只定义于
  [零样本账号暖启动优先级](../../skills/api2business/references/upstream-scheduling.md#零样本账号暖启动优先级)。
- 自动巡检主动分析低分的调度与供给原因，修复调度异常，供给整体质量不足时邮件说明。
  - 证据比较和处置边界只见
    [自动巡检低分归因与处置](../../skills/api2business/references/upstream-scheduling.md#自动巡检低分归因与处置)。

- 不提供服务的语音请求及其历史错误不得降低账号分、池级分或优先级质量依据。
  - 结构化判定和配置准入唯一见
    [不提供语音服务](../../skills/api2business/references/upstream-scheduling.md#不提供语音服务)。


## 池质量首字样本

- 成功请求缺少首字时间时，保留成功数，排除该条延迟样本。
- 无有效样本时保留空分位数。独立探活延迟不填入被动业务统计。
