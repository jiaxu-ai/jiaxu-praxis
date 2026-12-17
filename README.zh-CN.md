# Jiaxu Praxis

[English](README.md) · [首版设计方案](docs/architecture.zh-CN.md) · [贡献约定](CONTRIBUTING.md) · [可执行模型与 Go 代码生成](docs/executable-models.zh-CN.md)

Praxis 为人和 AI 提供构建、推演和验证企业运行模型的通用工具。用 TypeScript 定义对象和规则，在事实快照上预览状态变化，将适用的判断编译成原生 Go。接入方负责授权执行并记录实际结果。

假设首件某项尺寸的上限是 20.010 mm，实测 20.011 mm。示例只会提出复测建议，不会创建工单、放行或判废。这是虚构的测试条件。

## 本地运行

使用 Node.js 24.12 及以上的 24 系列版本，或 Node.js 26，另需 npm。运行示例不需要数据库、云端账号或大模型密钥。

```sh
npm ci --ignore-scripts
npm test
npm run demo
npm run demo:maintenance
npm run demo:replay
```

| 返回值 | 表达的判断 | 示例 |
| --- | --- | --- |
| `answer` | 现有证据能回答问题 | 该项尺寸在示例范围内 |
| `need` | 需要补证或重新取数 | 设备计数器可能更换过 |
| `deny` | 当前判断不能继续 | 图样版次不符 |
| `propose` | 提交人可以考虑的意图 | 建议复测，尚未执行 |

[首件检验](examples/first-article.ts)使用整数微米。19,990 至 20,010 含两个端点，缺读数与实测零分开处理。[设备保养复核](examples/maintenance.ts)检查两个计数读数之差，只能回答是否到达复核点。两个场景的数据、规则和阈值都是虚构的，不能作为实际生产、验收或维护依据。

## 从 Agent 视角试算

完成 `npm test` 后运行以下命令。示例宿主固定了测试身份、任务、对象和判断时刻。

```sh
node examples/first-article.ts describe
node examples/first-article.ts sample | node examples/first-article.ts preview
```

第一条命令只描述这次任务要用的模型。第二条输出试算结论和证据引用。把输入的 `subject.measured_um` 改成 20010、20011 或 null，可以观察单项符合、复测提议和补证三种结果。把实测记录的图样版次改成另一版，会得到拒绝结果。

[回放示例](examples/replay.ts)对同一记录分别改变读数和规格上限，保存三份快照，逐份验证试算结果。每个输出都标记为 simulation。程序读取 value、code 或 intent 与 params，reason 只用于说明。见[跨厂引用示例](test/scope.test.ts)和[第 2 版中间表示的升级说明](docs/architecture.zh-CN.md)。时间精度统一为 UTC 微秒，`expiresUs`、`nowUs`、`evaluatedAtUs` 与原 `*Ms` 字段有破坏性改名，详见升级说明。

## 看一份模型怎样生成代码与表结构

```sh
node dist/cli.js compile examples/first-article.model.ts build/first-article
node dist/cli.js check examples/first-article.model.ts build/first-article
```

- `model.json` 保存规范化的中间表示及模型声明的 SHA-256 摘要。
- `contract.ts` 生成记录和判断函数的类型契约。
- `schema.sql` 为新建的 PostgreSQL 模式生成表、组合主键、外键和索引。

`check` 只比对产物，不改写文件。编译器不连接数据库。类型擦除使用 Node 的实验性接口，运行时可能在标准错误中看到提示。

另有可选的数据库测试。准备本地专用 PostgreSQL 19 测试实例及 psql、createdb、dropdb，配置 PGPORT、PGUSER 和本地认证，测试角色须能创建数据库。运行 `npm run test:pg`。测试只连接本机回环地址，创建随机命名的空库，结束后清理该库。

## 开源范围

首版源码采用 [Apache-2.0](LICENSE)。包名 `@jiaxu/modeling`，命令名 `jx-model`。保留 npm 的 private 标记来防止误发布。可通过 `npm pack` 在另一个项目内安装验证。

内核提供声明、编译、校验、证据和试算。规则、真实数据、身份核验、访问控制、签字、交易和回执归接入方。请先阅读[首版设计与边界](docs/architecture.zh-CN.md)。
