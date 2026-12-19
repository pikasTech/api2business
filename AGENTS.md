# Api2Business Agent 索引

- [pikasTech/api2business](https://github.com/pikasTech/api2business) 是源码、规格、技能与 PR 的唯一权威仓库。
  其他仓库、历史副本和运行容器只交叉引用稳定路径。
- [项目技能](skills/api2business/SKILL.md)是操作入口。
  运行面、写入边界和缓存终态见[运行控制](docs/specs/runtime-control.md)。
- [网页复测与截图](skills/api2business/references/web-acceptance.md)覆盖全站首屏、交互和中断恢复。
  指标语义见[运维观测](docs/specs/operational-observability.md)，
  固定窗口操作见[巡检](skills/api2business/references/observability.md)。
- 上游资产边界和写入验收见[上游管理](docs/specs/upstream-management.md)，
  评分分层和缺失判定见[账号评分](docs/specs/account-scoring.md)。
  评分、探活、切号与调度的详细规则只见[上游与调度](skills/api2business/references/upstream-scheduling.md)。
- 共享钱包、额度缓存和失败保留见[额度监控](skills/api2business/references/quota-monitoring.md)。
  导入、退役、探活作业和公开复活见[账号操作](skills/api2business/references/account-operations.md)。
- [记账与核算](skills/api2business/references/accounting.md)区分业务流水和[用户用量估值](docs/specs/user-usage.md)。
  每日运营分析保存在本机 `.state/operations-daily/`，不提交。
  按业务日期记录收入、成本、资本、待履约变化、毛利和数据质量。
