# 智订阅

智订阅是团队 AI 账号和订阅台账。管理员可以管理人员、设备、账号、订阅和财务流水，在工作台查看待办和 Token 用量。员工可以检测本机登录的 AI 账号、确认领用并查看自己的账号。应用记录账号状态和操作日志，AI 服务商的登录密码由服务商管理。

当前版本用于试用。遇到问题可提交 [GitHub Issue](https://github.com/mrqiu2012/team_aisub_manager/issues)。

## 安装客户端

从 [GitHub Releases](https://github.com/mrqiu2012/team_aisub_manager/releases) 下载适合设备的安装包。Windows x64 运行安装程序后从开始菜单打开智订阅。macOS 打开对应芯片的磁盘映像，将智订阅拖到「应用程序」。

安装包包含完整桌面客户端。正式使用需要团队部署的台账服务。首次连接失败时，在员工确认页打开「设置台账服务地址」，填入管理员提供的 HTTPS 地址。服务与客户端在同一台电脑上运行时，默认使用 `http://127.0.0.1:18473`。开发版安装包使用本地签名或未签名，操作系统可能显示来源提示。

## 从源码运行

本机完整流程以 macOS 为入口。需要 Node.js 22.12+、Go 1.25+、PostgreSQL 16+ 和可在终端调用的 PostgreSQL 命令行工具。下载或克隆源码后，在项目根目录执行：

```sh
npm --prefix desktop ci
./打开智订阅.command
```

- **模拟演示**进入员工登录页。选择「许以宁 · DEMO-03」，使用演示密码 `123456` 体验检测与领用。通过左下角切换到管理台，演示管理员密码也是 `123456`。演示使用独立的临时数据库和客户端配置，正常关闭后清理。
- **正式运行**打开管理台。首次运行会初始化本机 PostgreSQL 数据目录和服务。用管理员密码登录，在「人员管理」添加员工。切换到员工工作区后，员工选择身份并登录。试用默认密码为 `123456`，正式环境部署时请设置 `TEAM_ADMIN_PASSWORD` 并管理员工的个人密码。

也可以分别运行服务器与客户端：

```sh
./scripts/start-server.sh
```

在另一个终端运行：

```sh
npm --prefix desktop start
```

本机默认管理端地址为 `http://127.0.0.1:18473`。安装依赖后可运行 `./scripts/open-admin.command` 打开管理台。本机数据库、运行日志和管理员 API 密钥由启动脚本保存在项目的 `.local/` 中。

## 团队部署

用 `go build -o team-server ./server` 构建服务。设置 `DATABASE_URL` 为团队 PostgreSQL 实例，`TEAM_ADMIN_KEY` 为至少 32 字符的随机密钥，`TEAM_ADMIN_PASSWORD` 为管理台密码，`TEAM_LISTEN` 为监听地址。服务端启动时执行数据库迁移。跨设备使用时，通过团队网络上的 HTTPS 反向代理提供员工接口，再将 HTTPS 地址设为客户端运行或打包时的 `TEAM_SERVER_URL`。

## 测试与打包

- `npm --prefix desktop test` 执行桌面构建和测试。
- `go test ./...` 运行服务端测试。数据库相关用例需要通过 `TEAM_SQL_TEST_URL` 指向完成迁移的测试库。
- 本机开发数据库启动后，可用 `TEAM_TEST_UI=1 ./scripts/test-sync.sh` 运行隔离台账的集成测试。
- `npm --prefix desktop run package:dir` 生成当前平台的桌面应用，输出到 `desktop/out/`。运行时所需的数据库和管理员凭据在服务端配置。
