# AI 自动投放 3.88.6

本项目用于查看巨量引擎广告消耗、跟踪直播场次、分析投放表现和管理经授权的投放操作。公开版提供企业甲（`orgalpha`）和企业乙（`orgbravo`）两套示例。

- [AI-Ocean-3.88.6](AI-Ocean-3.88.6/) 包含共用源码、企业配置、中心服务、桌面端、测试和构建工具。
- [oceanengine-core-3.88.6](oceanengine-core-3.88.6/) 包含授权、网关、控制服务和部署工具。

## 在本机运行演示

以下命令在仓库根目录执行，已在 macOS、Node.js 24.24.0 和 Python 3.12.13 环境验证。演示只需要 Node.js，使用合成数据和本机服务。任选一条命令，打开终端打印的本机地址，按回车结束。

```sh
node AI-Ocean-3.88.6/orgalpha/scripts/orgalpha-demo.mjs --no-open
node AI-Ocean-3.88.6/orgbravo/scripts/orgbravo-demo.mjs --no-open
```

## 检查源码和构建

使用 Node.js 24.24.x 和 Python 3.12。首次构建时使用新的输出目录。下列命令检查共用源码及生成文件是否一致，构建两个中心服务、四套桌面端目录和两个网关服务包，并重新构建核对桌面端内容。

```sh
mkdir -p dist
(
  set -e
  cd AI-Ocean-3.88.6
  python3.12 -B tools/compose.py --check
  python3.12 -B tools/center.py ../dist/centers
  python3.12 -IB tools/clients/public_build.py build ../dist/clients
  python3.12 -IB tools/clients/public_build.py verify ../dist/clients
)
python3.12 -IB oceanengine-core-3.88.6/deploy/independent/bundle.py --output dist/core.tar
python3.12 -IB oceanengine-core-3.88.6/deploy/independent/control_bundle.py --output dist/control.tar
```

`dist/clients` 包含两个企业的 macOS 和 Windows 桌面端代码及 SHA-256 清单。原生安装包还需要运行时、平台工具链和签名配置。涉及旧版本的升级、回退和历史回放工具需要另行提供相应基准或归档。

资金回放工具 `tools/verify-fund-replay.mjs` 的第 4 个参数为独立的[核对基准 JSON](AI-Ocean-3.88.6/tools/verify-fund-replay.example.json)。示例仅用于说明格式。可用 `--previous` 指定上一批次目录。

## 离线回归测试

在仓库根目录执行以下命令，运行 3.88.6 的专项测试。浏览器测试另需本机安装 Chrome 和 Playwright。若 Playwright 安装在仓库外，可将环境变量 `PLAYWRIGHT_PATH` 设为其模块目录的绝对路径。

```sh
cd AI-Ocean-3.88.6
node --test --test-concurrency=2 tests/v3886-*.test.mjs tests/v3886-*.e2e.mjs
```

测试中的企业、回放场次、投放读数和标识用于验证程序行为。公开包不含旧版安装包、生产配置或签名材料。跨版本、原生安装及 Linux 服务隔离测试需要额外环境。

## 接入真实业务前

[企业配置](AI-Ocean-3.88.6/profiles/)和[网关应用配置](oceanengine-core-3.88.6/config/applications.json)使用示例名称、编号和 `.invalid` 域名。接入时须使用自己的应用、回调地址、中心地址和授权范围，并同步更新对应的部署配置、生成文件和校验清单。请将密钥、设备授权、订单与投放记录保存在仓库外。真实账户的写入操作可能产生费用。

## 许可证

本项目按 [GNU 通用公共许可证第 3 版](LICENSE)（仅限第 3 版，`GPL-3.0-only`）发布。
