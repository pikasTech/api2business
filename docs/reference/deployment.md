# 部署参考

## 标准入口

- 所有新环境先克隆 Api2Business 仓库，不从压缩包、运行容器或其他项目复制部署文件。
- 唯一源码与 PR 权威仓库是 `https://github.com/pikasTech/api2business`。
- 克隆完成后进入仓库根目录，加载仓内 `skills/api2business/SKILL.md`。
- 后续环境识别、配置准备、部署方式选择、执行、验证和回滚均由该 skill 指引。
- 本 reference 只定义稳定部署合同，不替代 skill 的操作流程。

```bash
git clone https://github.com/pikasTech/api2business.git
cd api2business
```

## 原则

- 部署方式由运行环境决定，不绑定特定 CI、云厂商或编排器。
- 源码提交、镜像摘要、配置摘要和运行版本必须可追溯。
- Secret 只通过环境变量、Secret 挂载或外部 Secret 管理器注入。
- 日志、构建输出、清单和状态接口不得输出 Secret 值。
- API、worker 和 Web 必须使用同一版本的源码与配置。
- 主机运行面的 Temporal 地址由 `runtime.native.temporalAddress` 显式配置。
  - 生命周期入口不查询 Kubernetes，也不保留旧 Service 查询配置。
  - 地址变更时先用原生命令核验目标，再更新主机连接配置。

## 方式选择

- 单机或小规模运行可使用 `compose.yaml`。
- Kubernetes 可从 `deploy/kubernetes/manifest.yaml` 渲染环境清单。
- systemd、Nomad、托管容器或其他平台可直接使用 `Dockerfile` 产出的镜像。
- CI/CD 可以使用任意实现，但应保留构建、发布、上线验证三个独立阶段。

## 通用流程

1. 从受信任的源码提交构建不可变镜像。
2. 从 `config/api2business.example.yaml` 派生环境配置。
3. 在仓库外准备 Secret，并以只读方式注入。
4. 部署 API、worker 和 Web，保持版本一致。
5. 检查 API 健康端点、worker 健康状态和 Web 登录。
6. 记录源码提交、镜像摘要、配置摘要和部署时间。
7. 回滚时恢复上一组镜像摘要与配置摘要，不从运行容器反解配置。

## Compose

使用项目[生命周期入口](../../skills/api2business/SKILL.md#生命周期)。
构建、启动和状态查询从同一配置读取项目名、服务、文件和状态路径。

- 使用 `API2BUSINESS_CONFIG_PATH` 选择配置。
- 使用 `API2BUSINESS_STATE_ROOT` 指定持久化状态目录。
  - 未设置时 Compose 默认挂载 `/var/lib/api2business`。
- `native start` 从当前工作区构建镜像。
  - 工作区有未提交页面或模板时，不要用它发布。
  - 从已提交树构建镜像，再用 `--no-build` 替换对应服务。
- 使用 `API2BUSINESS_SECRET_ROOT` 指定仓库外 Secret 目录。
- 使用 `API2BUSINESS_INTEGRATION_ROOT` 挂载可选的外部集成文件。
- Compose Web 只允许按 owning 配置绑定 `127.0.0.1`；不得用 `--host 0.0.0.0` 覆盖。
  - 公开业务只经 `api2business.hwpod.com` 的 Caddy/TLS 入口，上游端口必须做旁路核验。
  - HTTPS 生产目标的 `secureCookies` 必须为 `true`；本地 native HTTP 调试可单独关闭。

## 已提交树重建并替换 L1

- 改动通过 PR 合入后，固定主工作区快进至对应提交。
  有并行改动时先按工作区规则保存并收敛，不丢弃、不带入构建。
- 在干净的主工作区执行 `native start --component all`。一次构建并启动同项目的
  API、worker 与 Web。只有已经核对对应版本的本地镜像时才加 `--no-build`。
  不新建第二个项目，不改端口和持久化路径。
- 启动后核对各组件的 `state` 和 `health`。
  结束前执行 `native status --component all` 回读。
  停止、缺失、启动中和不健康都会指出对应服务并返回非零。
  未配置健康检查的组件显示 `health=null`，用正式页面与业务读取确认。
- 继续核对健康端点和[部署验证](#验证)，必要时查
  `native logs --component api --tail 100`。构建结果与页面验收分开记录。

## Kubernetes

- 将模板占位符替换为镜像摘要、源码提交、配置摘要和 Base64 配置正文。
- 生产环境应根据存储、入口、网络策略和资源预算补充环境 overlay。
- `api2business-secrets` 只声明所需 key，不在 Git 中保存值。

## 开发检查

在 Api2Business 仓库根执行。发布前只需一轮全量测试，无需另外重复类型检查和单测。

```bash
cpu-limited bun run test:full
git diff --check
bun skills/api2business/scripts/api2business-cli.ts config validate
bun run deploy:validate
```

- 全量测试先运行 `check`，包含严格 TypeScript 检查与 `check:web`。
  再用 PostgreSQL 16 的 `pg_virtualenv` 启动临时数据库，运行全部 Bun 用例和 Go worker 测试。
  临时集群在 Bun 测试结束后销毁。root 临时目录不可穿越时，集群目录改用 `/run/postgresql`。
- 迭代时可用 `cpu-limited bun run check:web` 单查浏览器脚本的模块引用、DOM 类型和未使用变量。
  单跑 `bun test` 默认跳过数据库用例。定向结果注明范围。
- 先修真实返回类型、控件类型和陈旧夹具，再检查缺字段、空结果与真实零值。
  禁止放宽严格检查、排除测试或用类型断言遮蔽错误。
- 配置路径按[工作区](../../skills/api2business/SKILL.md#工作区)选择。核对提交文件，
  不带入运行配置、真实账本或其他任务的改动。

## 验证

```bash
curl -fsS https://<host>/health
bun run deploy:verify -- --base-url https://<host> --snapshot-json <snapshot.json>
```

- 首次发布还应验证登录、主要数据页、异步 worker 作业和持久化缓存。
- 每次原生发布后必须运行 `deploy:verify`。
  - Web 镜像的 `web` 阶段使用 `scripts/web-build.ts` 编译所有 HTML 入口。
    L1 在原监听地址提供构建产物并代理 API，页面禁止缓存。
    只有构建生成的哈希资源允许浏览器私有缓存。
    每页使用独立脚本入口，构建时预加载该页的静态依赖。
    导航和关键样式随静态页面交付，完整样式异步加载。
    用 [关键样式提取规则](../../scripts/web-critical.ts) 覆盖动态元素。
    核对预填后的调度平台按钮尺寸，避免首屏出现后重新换行。
    比较脚本体积时要统计入口及其预加载依赖，区分网络传输量和解压后体积。
    数据读取和用量数字提前显示的验收口径见[网页首屏性能](../specs/operational-observability.md#网页首屏性能)。
  - 页面必须包含“探活缓存命中”摘要卡。沿 HTML 引用检查主脚本和调度模块，
    分别核对哈希路径、内容类型和缓存头，确保没有加载开发客户端。
  - 提供的 snapshot 必须是 `cache.state=hit|stale|refreshed`、`cache.complete=true`，并包含 `data.probeHistory.cacheSummary`。
  - 发布校验失败时，先比对镜像、提交和前端 revision；不得用浏览器刷新或手改文案掩盖旧 bundle。
- 验证失败时保留旧版本服务，先定位源码、镜像、配置、Secret 或网络中的首个断点。
