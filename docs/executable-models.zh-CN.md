# 可执行模型

[English](executable-models.md)

人和 AI 通过模型说明一次判断所需的事实、约束与可提议的变化。模型作者用受审的 TS 函数表达判断。接入方提供有来源和版本的证据，分别在假设分支和受控事务中使用同一份规则。后续取得的实际观测可用于检验预测。

## 一件虚构工具的两条路径

[完整代码与运行断言](../test/transition.test.ts)中，工具当前已分度两次。准备工作完成后，规则提议分度一次并给出下一计数 3。若从原快照重算，结果仍为 3。若在新的假设分支采用第一次提议，再推一步会得到 4。准备证据缺失时返回补证，计数保持不变。整个过程不会驱动设备。

```ts
intents: { rotate: { next: { type: 'int' } } },
transitions: { rotate: { used: 'next' } },
```

声明的含义是让主体字段 used 接收意图 rotate 的参数 next。`transitions` 也支持在必填整数字段与参数之间声明增量变化（如 `{ free: { sub: 'qty' }, reserved: { add: 'qty' } }`）。只有通过校验的提议才会得到对应的 changes。允许变化的目标仅限本次可见且类型一致的必填整数和布尔字段。标识、版本、作用域、引用和隐藏字段不可改。宿主决定是否把变化应用到新的分支。原快照、假设变化、真实回执和后续观测要分别留存。

## 状态不变量、结构化补证与缺口答复

模型可在对象级（`model.invariants`）或判断级（`decision.invariants`）声明后置状态不变量，同时声明结构化补证目录（`needs`）与包含可确认量及缺口的 `answer`：

```ts
invariants: {
  bin: {
    nonNegative: ['free', 'reserved'],
    conserve: [['free', 'reserved']],
    bounds: { reserved: { min: 0, max: 500 } },
  },
},
decisions: {
  allocate: {
    on: 'bin',
    needs: { cycle_count: { missing: ['counted', 'free'], suppliedBy: 'warehouse_counter' } },
    answer: { confirmable: { type: 'int' }, gap: { type: 'int' }, missing_fact: { type: 'text' } },
    intents: { reserve_stock: { qty: { type: 'int' } } },
    transitions: { reserve_stock: { free: { sub: 'qty' }, reserved: { add: 'qty' } } },
  },
}
```

- **后置状态不变量**：`add`/`sub` 按安全整数算术求值（超出 `±(2^53 - 1)` 时拒绝并返回 `invalid_result`），随后依次检查 `nonNegative`（变化后字段 `>= 0`）、`conserve`（组内字段在变化前后的精确整数总和相等）与 `bounds`（`min <= after[f] <= max`，对象级与判断级 `bounds` 自动按更严格的交集合并，若合并后 `min > max` 则在编译期拒绝）。一旦违反不变量，TS `preview()` 与 Go `Decide` / `Step` 均确定性地返回 `deny`（`invariant_violated`），不产生 `changes`，输入副本保持原状。
- **结构化 `needs`**：声明 `needs` 后，TS 类型与 Go 编译器都会将 `need` 的 `code` 约束在已声明范围内，并在返回结果中自动填入 `missing` 与 `suppliedBy`；未声明 `needs` 的判断保持原有行为。
- **可确认部分与缺口 `answer`**：多字段 `answer` 支持整型、布尔与字面量文本字段，Go 目标同样支持在条件块内绑定局部整型常量计算缺口。

## 带集合完整性门禁的 1 对多子集合与权威数据源绑定

当判断依赖共享资源名下的 1 对多竞争记录（例如同一库存批次上的多笔活动预留）时，可在判断上声明 `collections`，并通过 `model.bindings` 将模型对象字段映射到宿主现有的权威视图或记录：

```ts
bindings: {
  lot: {
    source: 'inventory.lot_balance_v1',
    scope: 'entity',
    asOf: 'snapshot_at_us',
    fields: { on_hand: 'on_hand_qty', allocated: 'allocated_qty', requested: 'request_qty' },
  },
},
decisions: {
  allocate_lot: {
    on: 'lot',
    collections: { reservations: { of: 'reservation', via: 'lot_id' } },
    select: { lot: ['on_hand', 'allocated', 'requested'], reservation: ['lot_id', 'qty'] },
    // ...
  },
}
```

- **集合完整性门禁**：每个子集合输入携带 `{ complete: boolean, items: [...] }`。在调用规则前，`preview()` 与 Go `Decide` 都会逐项核验身份、版本、投影字段、外键归属（`item[via] === subject.id`，不符时返回 `deny` / `invalid_reference_shape`）与跨证据快照一致性（不一致时返回 `need` / `conflicting_evidence`）。只要任一已声明子集合的 `complete === false`（例如分页或截断结果），求值立即返回 `need`（`incomplete_set`），绝不基于残缺集合超额承诺共享容量。通过核验的子集合记录会按确定性顺序写入 `preview()` 的 `evidence`，并在 `simulate` 与 `policy.Simulate` 中作为只读快照保留。
- **纯集合聚合（`count`、`sum`）**：规则可从 `@jiaxu/modeling` 导入 `count` 与 `sum`，将 `count(c.reservations)` 或 `sum(c.reservations, 'qty')` 绑定为局部常量。TS `preview()` 与零依赖 Go 代码按相同顺序逐步累加 `sum`，一旦任一中间和或最终和超出 `±(2^53 - 1)`，两端均返回 `deny`（`invalid_result`）。
- **权威数据源绑定（`bindings`、`projectBoundRow`）**：`model.bindings` 要求覆盖目标对象 100% 的已声明字段并校验作用域（默认 `'entity'`，`shared` 对象为 `'tenant'`）。`describe()` 与 `compileGo` 的 `manifest` 会输出 `bindingsDigest` 及按 `select` 收窄后的参与对象绑定信息；`projectBoundRow(model, objectName, rawRow, decisionKey?)` 可将宿主原始权威记录直接投影为规范化的 Praxis 行快照。

## 一份定义生成多种产物

```ts
import { compileContract } from '@jiaxu/modeling/compiler';
import { compileGo } from '@jiaxu/modeling/go';

const { types, ir } = compileContract(modelSource);
const { go, manifest } = compileGo(modelSource, ruleSource, 'release');
```

编译声明和规则时只解析源码。单判断模型可省略第三个参数 `decisionKey`，多判断模型按 `decisionKey` 将每个判断编译到独立的 Go 包。已有业务数据可以直接提供授权投影，使用 compileContract 时无需生成数据库表。原有 compile 和 CLI 仍会输出空库 DDL。构建时运行严格类型检查，格式化并编译 Go 代码，逐项对照两端结果。每次发布绑定模型摘要、规则原文摘要、格式化前的程序摘要与时钟单位。保留受审制品及可恢复的证据，单靠摘要无法复原历史判断。

## Go 目标的范围

支持多对象模型（含 `shared` 对象）、显式 `select` 投影、可选 `via` 只读关联对象（必填引用或 `nullable: true` 可空引用）、可选 `collections` 1 对多子集合（声明时 `Input` 附带 `ID` 与 `Collections`），以及参与对象投影后的必填整型与布尔字段（无需进入 Go 的文本、日期、时刻或引用字段可通过 `select` 隐去，`[]` 可将关联对象仅投影为 `ID` 与 `Revision`）。当未声明 `via` 与 `collections` 时，`Input` 保持原有的扁平结构体；声明 `via` 时，`Input` 附带 `Links` 及带 `ID`、`Revision` 与投影字段的只读 `*<Edge>Link` 结构体。函数使用 `({ subject: s, links?: l, collections?: c }, nowUs)` 具名导出箭头函数（可在文件顶部声明 `import { count, sum } from '@jiaxu/modeling'`）。支持整数常量、`count(c.<collection>)`、`sum(c.<collection>, '<intField>')`、布尔运算、比较、可空关联判空（`l.review === null`、`l.review !== null`，编译器强制要求先判空或通过 `&&`/`||` 短路保护后才能读取 `l.<link>.<field>`）、条件提前返回及一个最终返回。每次加减或集合聚合单独绑定为常量。任意函数调用、循环、可变状态、嵌套算式、文本提议参数等不在此目标的范围内。

Go 按 IEEE 754 双精度逐步计算每次加减和比较，与 JS 执行 TS 规则的方式完全相同。因此两端对任何输入都给出同一结论，中间值超过 2^53 时也一样。与 `preview()` 相同，时钟超出安全整数范围返回 `not_authorized`，主体整数字段越界返回 `invalid_subject_shape`，必填关联对象缺失返回 `missing_reference`（`need`），关联对象的 `ID`、`Revision` 或整数字段不合法返回 `invalid_reference_shape`，同一关联记录出现不一致快照返回 `conflicting_evidence`（`need`），整数结果越界返回 `invalid_result`。实际的件数和时间戳达不到这个量级。依赖这种数值的规则，在两种语言里会同样出错。生成文件保持零标准库依赖并声明 `package policy`，每个判断放在单独的 Go 包里。

生成的 policy.Decide 使用 UTC 微秒和 Go 1.24 以上的 JSON 标签，运行无需 Node。Go 接入方在构造输入前验证字段齐备性、身份、可见范围、引用、版本和时效，避免把未提供的字段当作零值。真实提交时在共享资源锁内重新读取事实并求值，核对审批、参数和幂等键，在事务中写入变化及回执。模拟值不能直接落账。

## 兼容性

显式 select 需要列齐所有参与对象，空数组只保留身份与版本。describe 增加 positiveIntegers 和已声明的 transitions。模型数值字面量和示例 JSON 的数字使用十进制整数写法。重新构建受影响的契约，并按新摘要签发上下文。

## 对照能证明什么

TS 与 Go 结果一致，只说明编译器保留了规则。两端来自同一份源码，规则写错或状态变化映射错，对照照样通过。下游做过一次故障注入：把一个 transition 映射到错误的参数，重新生成后，全部 TS/Go 对照和所有不含 `changes` 的预期都通过了。预期结果要独立于两端实现来写，必须包含预测的 `changes`，并保留缺证和应当拒绝的反例。[test/go-parity.test.ts](../test/go-parity.test.ts) 按这种方式编译、检查并运行生成的 Go，与 `preview()` 逐项比较。

## 假设分支不是快照

在应用过前一步 `changes` 的分支上试算，证据里仍标着基线版本，只有 `trace.inputDigest` 不同。在把结果当作对当前事实的判断之前，先比对这个摘要与已存快照，或在授权中给每个假设分支签发单独的版本。模拟出的变化不进入事务：宿主在自己的锁内重新取证、重新判断。

## 在 TS 与 Go 中比较路径与多步推演

`policy.Step(s, nowUs)` 按值接收一份已授权的输入，调用生成的判断，仅把本次提议中声明的字段变化放到返回副本。保留起点，可从同一份输入尝试不同的先后顺序。继续推演时传入上一步的副本，每步明确时间。答复、补证、拒绝和无变化声明的提议保留输入。调用方不能向 Step 传入自己拼装的变化。

需要对一组显式时间点 `clocksUs` 连续推演时，可在 TS 中调用 `simulate(model, key, grant, clocksUs, input, binding)`，或在生成的 Go 代码中调用 `policy.Simulate(initial, clocksUs)`。两者都从基线副本出发，第 `0` 步标记 `hypothetical: false`，后续基于未执行提议继续推演的分支步标记 `hypothetical: true`；只读关联对象在整条推演轨迹中保持原封不动，主体状态仅在提议通过不变量核验后推进，一旦某一步返回 `answer`、`need` 或 `deny`（含 `invariant_violated` 与越界时钟）即刻停止，绝不改动原始基线输入。

## 核对预测状态与权威观测

当宿主在真实事务中完成操作并取得权威业务回执（例如真实的出库、发运或盘点记录，而非调用方自报的完成标记）后，可在 TS 中调用 `reconcile(model, objectName, predicted, observed, fields?)`，或在生成的零依赖 Go 代码中调用 `policy.Reconcile(predicted, observed)`，将预测的后置状态与实际观测状态逐字段比对：

- 两者按确定性的字段顺序核对主体字段，仅当全部核对字段一致时返回 `matched: true`。
- 每个偏差项 `FieldDrift` 记录 `{ field, predicted, observed }`，并在两个值均为安全整数且差值未越界时自动附带精确有符号差值 `delta = observed - predicted`。

接入方负责选择基线、检查证据版本、隔离分支与重新取证。正式签发需要独立授权和事务内复核，不能把模拟副本直接落账。程序结构更新后摘要会改变，升级时需重新生成并保留历史版本。
