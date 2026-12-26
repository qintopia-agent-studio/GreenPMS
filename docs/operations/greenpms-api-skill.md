# 通用 Green PMS API Skill

源码位于 `skills/greenpms-api/`，任何运行时均通过同一组 API 和现有 API Key 权限办理业务。Skill 不扩大命令、物业或角色权限，不改变 PMS 服务端业务规则；门店已有职责、展示口径和业务授权要求仍有效。

1.1.1 补充普通企微在住单的跨日提前退房和客户留存，分别使用 SHORTEN_STAY、RETAIN_ORDER_FUNDS。同步现有建单、会员临时安排及混合收款核对说明。

1.1.0 新增 `match-lodging`，可用具备相应物业权限的管理员 Token 逐笔释放已冲销房费并匹配。输入和回执见[操作说明](lodging-payment-release-and-match.md)。

## 包与执行方式

部署包只有 `SKILL.md`、`scripts/greenpms.py` 和两份业务/恢复参考。执行器使用 Python 3 标准库，依赖 POSIX 文件锁与信号；不需要安装 requests。连接沿用 `GREENPMS_BASE_URL`、`GREENPMS_API_TOKEN`、`GREENPMS_PROPERTY_ID`，要求 HTTPS。每次 HTTP 请求默认有 30 秒完整响应期限，可通过 `GREENPMS_HTTP_TIMEOUT_SECONDS` 在 1–120 秒内调整。

执行器持久化相互独立的 Preview、Confirm 和恢复幂等键，以私有文件保存原输入和结果。命令来源、门店、凭据指纹或业务目标不符时不继续写入。HTTP 断连、超时或无法确认结果时保留原身份；再次执行 `commit` 不会盲目重提，只能查询或显式恢复原尝试。状态文件包含业务数据，应保存在运行时私有目录，不上传到代码仓库或群聊。

v1.0.1 将建单和完成住宿的锁定确认原因绑定到预览 effect：可省略 `--reason`，显式不匹配时在发请求前拒绝且不改变 PREPARED 状态。员工事实确认及 `--confirmed` 继续保留。订单查询示例包含服务端 `allowedActions`，用于先选命令；多命令 `schema` 共享一次 OpenAPI 请求；失败查询保留完整的脱敏错误，不对其应用业务字段筛选。这些改动减少可避免的探测、拒绝和重新预览，不保证整轮模型或消息处理耗时。

员工明确业务需求且预览无新增影响时连续办理；对象歧义、未确定事实或新风险决定才需要对话确认。正式提交与业务回读分开判断。执行器的 `businessVerified=false` 是刻意保留的边界：HTTP 成功无法自动代替所有命令各自的金额、库存、会员权益和履约核验，调用者须按业务索引核对。

## 版本化安装到 Hermes Profile

先核对目标 Profile、运行中服务和现有 Skill 清单。仅在已授权的目标 Profile 安装，不触碰 `.env`、配置、会话、记忆、定时任务或 Hermes core。不要用符号链接绕过 Profile 的 Skill 路径约束。

从已提交并验证的精确 Git commit 创建归档，不使用含未提交文件的工作目录打包：

```bash
RELEASE="完整的40位Git提交"
git archive --format=tar "$RELEASE" \
  skills/greenpms-api/SKILL.md \
  skills/greenpms-api/scripts/greenpms.py \
  skills/greenpms-api/references/business.md \
  skills/greenpms-api/references/recovery.md \
  scripts/skills/install-hermes-skill.py \
  | gzip -n > greenpms-api.tar.gz
shasum -a 256 greenpms-api.tar.gz
```

把完整归档上传到该运行用户的私有 staging 目录，核对 SHA-256 后解包。用归档内安装器执行。以下参数均替换为本次明确值；凭据不出现在命令行：

```bash
python3 "$STAGE/scripts/skills/install-hermes-skill.py" \
  --profile "$PROFILE" --source "$STAGE/skills/greenpms-api" \
  --release "$RELEASE" --artifact "$ARCHIVE" --artifact-sha256 "$ARCHIVE_SHA"
```

默认为只读预检。核对预检对象和变化后以相同参数加 `--apply` 安装。安装器核验归档摘要、Git archive 提交、四个源文件和自身字节；安装与回退共享 Profile 锁，拒绝 symlink 路径和并发变化。安装收据、原文件备份与渲染包保存在 Profile 的 `.skill-deployments/greenpms-api/<commit>/`，使用私有权限。

已有 `greenpms-operator` 需要转用通用执行器时，先只读获取其摘要，再追加 `--expected-operator-sha256 "$OPERATOR_SHA"`。安装器只插入通用入口，并纠正“每次顺序读取四个接入接口”和“从 Preview 取 propertyId”这两处旧 API 指引；保留其余运营规则。目标文件摘要变化就停止，不能用重试覆盖他人更新。未提供此参数时不修改原 operator Skill；只读 Skill 始终保留。

源 Skill 使用通用 frontmatter。安装时增添 Hermes 读取的根级 `required_environment_variables`，声明三个既有环境变量；安装器不写变量值。部署后应使用目标机器实际版本的 `skills_list`、`skill_view` 和配置作用域核对加载与环境就绪，不依赖上游新版本行为。

## 验证与回退

部署后检查四个文件摘要、安装收据、原 operator 指引与只读 Skill 保留情况，以及 gateway 仍在运行。通过 Profile 的正常密钥作用域执行 `me` 和按需 `schema CHECK_OUT`，只输出身份权限和 schema 存在性摘要，不输出 Token、认证头或完整凭据文件。默认不重启服务、不清除会话、不代员工办理真实业务。

已有群聊可能继续复用缓存 Agent、原系统提示和已加载的旧 Skill 正文。`skills_list` 能发现新包，不代表旧系统提示已刷新；应核对所部署 Hermes 版本的实际缓存机制。首次在已有群聊使用时明确提出：“请先加载 `greenpms-api` Skill，再按它办理这次业务。”由 `skill_view` 读取新包即可，不把清空会话或重启服务设为前置条件。

安装和只读连通成功，不等于真实模型已自动采用 Skill 或业务人工验收通过。使用下一次已获授权的日常业务验证：能够加载执行器；正常流程无需重复四接口接入；只有必要业务问题才追问；正式成功与回读吻合后才报告完成。断连恢复应使用原状态文件，禁止换键重办。

如需撤销本次安装，执行归档内安装器：

```bash
python3 "$STAGE/scripts/skills/install-hermes-skill.py" \
  --profile "$PROFILE" --release "$RELEASE" --rollback
```

回退前校验现有内容和备份摘要，恢复部署前 Skill 与 operator 原文；有后续修改就拒绝覆盖。收据为 `PREPARED` 时，先按收据核对已知文件状态，由安装器恢复；未知状态须保留现场调查，不手改收据使检查通过。

## 开发验证

```bash
python3 -m unittest discover -s skills/greenpms-api/tests -v
node --import tsx tests/helpers/run-database-test-suite.ts -- \
  npx vitest run tests/contract/skill-client.contract.test.ts
```

合同测试仅连接隔离测试库，以受限数据库角色提供本地 HTTPS API；验证真实执行器的报价、建单、入住、退房以及提交成功后丢响应的恢复。测试中的收退款及客房数据均为合成数据。不要将测试连接指向生产库。Skill 前向场景测试与真实模型/群聊验收分别记录。

## 岸岸普通员工能力核对

以发布版本的 `ordinaryStaffCommandGrants` 和当前功能开关为准。新增普通员工操作时，同一功能 PR 要覆盖令牌调用、预览与确认、失败恢复、业务结果回读、执行器和业务指引。既有命令新增输入分支、独立查询或写接口时，补相应令牌契约测试，核对页面与接口使用相同业务约束。仅有命令名不能证明所有分支可用。

1. 开发时运行 `npx vitest run apps/api/src/staff-skill.test.ts`。常规单测会用实际执行器检查普通员工命令能否识别预览与确认结构，以及操作包业务指引是否覆盖。测试不连接生产，不持有密钥。
2. 正式发布时核对本店、岸岸身份、普通员工角色和原令牌。沿用既有权限管理和审计，按本次变更的员工操作逐项同步，安装对应操作包并保留现场指引。禁止向所有令牌批量追加权限。权限减少或发现额外权限时核实差异，禁止通过扩大角色、改用管理员令牌或跳过校验消除差异。
3. 在目标版本的仓库根目录导出有效命令名。把命令名和同版本核对脚本交给岸岸的受控运行环境。两端不共享凭据。

   ```bash
   node --import tsx --input-type=module -e 'import {ordinaryStaffCommandGrants,commandFeatureEnabled} from "@qintopia/domain"; console.log(ordinaryStaffCommandGrants.filter(commandFeatureEnabled).join("\n"))' > staff-commands.txt
   ```

4. 在岸岸原有密钥作用域中以已安装操作包目录运行。以下示例使用 Bash，参数只包含路径和命令名。

   ```bash
   readarray -t commands < staff-commands.txt
   python3 -B scripts/skills/check-staff-api.py "$SKILL_DIR" "${commands[@]}"
   ```

脚本仅 GET 当前身份和 OpenAPI，不创建业务预览或写入。成功要求令牌可写、门店有效权限与清单完全一致、执行器支持并有操作说明。核对缺项、超出范围、接口或执行器不支持、指引遗漏四类差异。失败时定位并修复后再回读。记录版本、差异和核对结果，不保存密钥。另行验收新增分支和真实对话，不能以此检查代替实际业务验收。

## 1.2.0 业务权限

适用 [同角色业务授权规格](../implementation/spec-role-business-parity.md)。目录和补转复用预览确认，独立操作的命令、目标、回读见 [专项操作](../../skills/greenpms-api/references/business.md#专项操作)。账号、密码和密钥管理仅限网页登录。旧令牌不会自动获得新的业务范围。发布后明确区分未授权和接口缺失，不得为消除差异自动授权。核对岸岸时使用普通员工清单，新增专项权限需分别勾选，未获授权的列明为待授权。

## 1.3.0 首次接入共用知识

先在目标版本验证接口，再一次性更新操作包。后续纯规则变化只更新 [共用知识](assistant-knowledge.md)。接口或确认方式变化仍要核对执行器与原状态文件的兼容性。

`GET /api/v1/business-knowledge?propertyId=…` 使用 Bearer Token 和本店 READ。每项新任务运行 `python3 scripts/greenpms.py knowledge` 查看有权阅读的主题 id、title。加 `topic=order-search` 或运行 `python3 scripts/greenpms.py knowledge order-search` 仅取该主题和 rules。已知 ID 可直接取正文。两个请求都返回实际运行的 version、revision、paymentAllocationEnabled 和本店 allowedActions（与 me 同一计算方式）。开关与命令列表不能代替门店来源、目标订单动作、授权及最终服务端检查。未登录返回 401，跨店或网页登录返回 403，主题不存在或不可见统一返回 404。

不持久化知识缓存。任务内如发现服务、门店、身份、权限、开关、版本或修订变化，重新获取全部相关主题，修订号只比较是否相同。回退到接口上线前、网络失败、响应不兼容或缺失主题时说明无法核实，暂停依赖该规则的办理，不使用历史说明兜底。结果未知仍按原状态恢复回读，不重新提交。获取知识是智能体任务指引，未改变既有写入协议。
