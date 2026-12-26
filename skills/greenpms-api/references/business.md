# 业务索引：按意图选择 API，再核对真实结果

以下是路由和结果核对清单，不代替当前 OpenAPI 的必填参数。参数不明确时用 `schema COMMAND`；不猜 ID、日期、金额、流水、会员产品或业务确认事实。

## 查询

| 目的 | 路径与注意点 |
| --- | --- |
| 身份、门店和有效命令 | `GET /api/v1/me`；按目标物业读取 `propertyAccess`、`allowedActions` |
| 房号定位住宿订单 | `GET /api/v1/orders?propertyId=…&query=…`；使用历史列表分页核实唯一订单。房号匹配后再核当前房间、住客和状态 |
| 某营业日的工作列表 | 同一路径使用 `workDate=YYYY-MM-DD`；不得混用 history filters、`pageSize`、`beforeId`。列表不是当天实际履约事件账 |
| 单个订单权威详情 | `GET /api/v1/orders/{orderId}`；看当前安排、订单/Stay 状态、履约、资金事实与金额 |
| 会员定位与详情 | `GET /api/v1/members?propertyId=…&query=…`；`GET /api/v1/members/{memberId}?propertyId=…` |
| 维修前后库存 | `GET /api/v1/properties/{propertyId}/availability?arrivalDate=…&departureDate=…`；维修床位和父房互斥，区间左闭右开 |
| 房态详情 | `GET /api/v1/properties/{propertyId}/room-status?arrivalDate=…&departureDate=…`；最多30天、按分页完整性读取。普通占用 conflicts 不直接代表双订 |
| 外部流水分配/留存资金 | `GET /api/v2/external-payments?propertyId=…`、`GET /api/v2/retained-funds?propertyId=…`；先核功能开关、来源与归属 |
| 独立资金事实 | `GET /api/v1/facts/{factId}`；核对类型、订单、金额、来源及冲销/退款关系 |

首次需要房源、会员产品、定价策略等参考 ID 时读取 `/api/v1/meta` 的相应部分。引用用户提供的对象前仍须核对当前可见范围。金额使用整数分；日期按门店 timezone/businessDate，不以会话起始日期代替今天。完整列表需处理其实际分页协议；查询失败不是空列表。

## 住宿

先读目标订单详情的 `allowedActions`（包括 `enabled`、`disabledReason`）、`effectiveArrangement.businessDate`、订单/Stay 状态和 `fulfillment`。`CHECK_IN` 用于实际办理入住，`CHECK_OUT` 用于已入住订单退房；当预订订单漏记入住、客人实际已完成住宿且离店，并且 `COMPLETE_STAY` 可用时，使用它一次补齐入住和退房，不先补普通入住再试退房。动作可用不代表业务事实已确认；未住过、未离店或存在歧义时先对话核实。动作被禁用时按原因处理，不能换命令规避。

| 意图 | 命令与结果 |
| --- | --- |
| 报价和建单 | `quote` 执行 `CREATE_QUOTE`，再以 quoteId `CREATE_ORDER`；成功后读取新 orderId、日期、房源、金额和状态 |
| 入住/普通退房 | `CHECK_IN` → CHECKED_IN/IN_HOUSE 和入住事实；`CHECK_OUT` → CHECKED_OUT/COMPLETED 和退房事实。日期/状态不符时依服务端反馈处理，不用普通退房代替缩住 |
| 预订改期/续住/缩住 | `RESCHEDULE_STAY` / `EXTEND_STAY` / `SHORTEN_STAY`；同一订单的新日期、当前计价和生效库存。按 completionMode 区分继续在住与已退房 |
| 换房 | `MOVE_UNIT`；核对生效日后的目标房间、此前历史安排和金额/权益变化 |
| 同住人 | `MANAGE_ORDER_OCCUPANTS`；核对增删目标和人数，主要入住人不可作为普通同行人删除 |
| 调价 | `REPRICE_ORDER`；确认授权的目标金额，核对当前合同金额；不自动登记收退款 |
| 取消/未到 | `CANCEL_ORDER` / `MARK_NO_SHOW`；核对终止状态和库存释放。未到受门店时间门槛限制，取消不证明钱已退 |
| 撤销误入住 | `REVOKE_CHECK_IN`；必须真实确认未使用房间，再核对撤销状态与保留的原入住记录 |
| 补齐漏记的已完成住宿 | `COMPLETE_STAY`；须确认实际完成事实，回读入住/退房履约都存在且仅一次，不编造实际发生 |

`CREATE_ORDER` 和 `COMPLETE_STAY` 的确认原因由执行器从预览 effect 中原样确定，预览输出 `confirmationReason`。这几类提交省略 `--reason` 即可：普通建单使用 `CREATE_STANDARD_ORDER` 和空 note；补录建单使用 `BACKFILL_STAY` 及锁定补录原因；临时换类建单使用 `TEMPORARY_OTHER_ROOM` 及锁定安排原因；`COMPLETE_STAY` 使用 `COMPLETE_STAY` 及预览的 `reasonNote`。传入不同文字会在本地拒绝，预览仍可使用；改为省略 `--reason`，无需重新预览。原因原文已在预览中确认，不要在正式提交时补写一段新总结。`--confirmed` 仍要求员工意图覆盖效果和必要业务事实。

普通付费建单若省略 `bookingChannelCode` 后收到明确的渠道校验错误，按已核实的订房渠道补齐后再新建预览；渠道不明时先核实，不编造渠道订单号。`PREVIEW_UNKNOWN` 若附有明确的 HTTP 400 校验拒绝，按错误正文处理；只有预览响应丢失时才用同一状态文件与相同输入重放。关联已有收款前，核对流水归属、可分配余额和订单差额；建单与关联后分别回读，不把已预订误报为已入住。

会员住宿报价若明确拒绝当前房型，并提示可临时安排到其他整间房，先核查原权益适用房型的库存。向负责人说明保留指定房号需确认临时跨房型安排，或改订适用房型；不要把原先指定房号并要求核销权益视为已确认例外。获确认后才按当前契约重新报价并预览建单。全额使用会员权益的住宿建单不填渠道或渠道订单号；临时跨房型建单传已确认的安排原因，入住后回读权益状态，区分预订占用与入住核销。

### 提前离店

1. 以门店营业日解析“昨天”，核准唯一在住单。实际离店日须晚于入住、早于计划离店。已到或超过计划日仍在住，普通企微直订可跨日补办。会员、免费、外部渠道不可跨日补办，已退房不可重复提交。普通迟录 CHECK_OUT 只按原计划日生效。
2. 先核对订单 SHORTEN_STAY 和门店权限。若同时要求留存，先核对 me 的该店 RETAIN_ORDER_FUNDS、留存开关、原企微流水可用份额、既有留存、款项归属和客户意向。条件不明先核实。以 orderId 和 newDepartureDate 预览 SHORTEN_STAY，不传原优惠。只有本次明确优惠才传 targetCurrentContractAmountMinor（整数分）和 manualPriceAdjustmentReason。
3. 核对 before、after、businessDate、实住晚数、重算价、净收及差额。未来缩短是 SHORTEN_IN_HOUSE，仍在住。当天和补办均应为 EARLY_CHECK_OUT，确认后回读 CHECKED_OUT、COMPLETED、退房日期和 fulfillment.checkOut。补办回执 fulfillmentTiming 应有 effectiveDate 为实际离店日、recordedBusinessDate 为办理日、recordingMode 为 LATE_RECORDED。禁止再提交 CHECK_OUT。
4. 超收参考额不等于已留存或已退款。若明确留存，用独立状态文件预览 RETAIN_ORDER_FUNDS，传 orderId、sourceFactId（有效原收款份额）、amountMinor、ownerName、ownerContact（联系方式或核验依据）、confirmationNote。核对 remainingBefore 后按授权提交，回读 /api/v2/retained-funds?propertyId=…&orderId=…&status=ALL，核对 retainedFundId 对应的来源、归属和 remainingMinor。不得重复收款或退款。退房成功而留存失败，分别报告，先恢复原回执，只补未成功的步骤。

## 会员与资金

| 意图 | 命令与结果 |
| --- | --- |
| 建会员 | `CREATE_MEMBER`；读取准确 memberId；新增档案不自动办卡或赠送权益 |
| 办卡/收款/纠正/激活 | `CREATE_MEMBERSHIP_ORDER`、`RECORD_MEMBERSHIP_PAYMENT`、`CORRECT_MEMBERSHIP_PAYMENT`、`ACTIVATE_MEMBERSHIP_ORDER`；核对会员订单、实收差额、追加纠正记录及合同/权益。差额按现有规则处理，不私自抹平 |
| 取消空白会员单 | `CANCEL_MEMBERSHIP_ORDER`；仅待生效且无任何收款/合同/权益关联的单可取消，核对 VOIDED 和取消记录 |
| 纠正权益余额 | `CORRECT_MEMBER_ENTITLEMENT_BALANCE`；核对当前余额、授权的目标余额及追加台账；旧 expectedAvailableBalance 失效须重新核实 |
| 住宿款转会员 | `CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP`；主住客缺手机号时，无更正权请管理员在本单补齐，勿称已通知；有权按原更正流程补齐后继续核对。先核住宿订单、会员、收款来源、会员产品与补款；回读住宿资金、会员资金、已消费和剩余权益，不重复算钱 |
| 住宿收款/退款登记 | `RECORD_COLLECTION` / `RECORD_REFUND`；核对金额、成功外部流水和对应订单份额；回读资金事实及剩余可分配/可退金额。无记录不能推断已收或已退，取消、未到、撤销入住不指引直接收款。真实企微收退均漏记时须核对两项授权、退款动作可用及 `refundReconciliationAvailable=true`，按当前 schema 成组补齐，不另补重复收款 |
| 已冲销房费仍被占用，匹配到指定住宿订单 | 使用 `match-lodging 流水号 元金额 目标订单号`。管理员写 Token 明确获准释放、收款及冲销后，可预览、按原份额逐笔释放、匹配并取回两类回执和两个余额。 |
| 冲正 | `REVERSE_FACT`；确认具体错误事实，核对追加冲正及保留原记录，不将冲正解释为外部退款 |
| 留存/使用/释放/退留存款 | `RETAIN_ORDER_FUNDS`、`APPLY_RETAINED_FUNDS`、`RELEASE_RETAINED_FUNDS`、`REFUND_RETAINED_FUNDS`；确认款项归属和用途授权，核对留存、使用、释放、退款及剩余额度；内部划转不新增现金 |

一笔外部流水混含房费与非住宿费用时，先确认各部分金额和归属；若 PMS 没有对应非住宿科目且客服确认拆分，仅按房费份额提交 `RECORD_COLLECTION`，不要抬高住宿合同价或把非住宿费用挂为住宿超收。回读住宿订单的资金事实与差额，再用原流水 ID 核对已分配金额和未分配余额；未分配余额不等于另一账已入账。

会员操作一般回读 `/api/v1/members/{已知memberId}?propertyId={门店}`；memberId 可来自原输入或正式结果，不能把 membershipOrderId 当 memberId。资金操作一般回读对应订单、必要资金事实和留存/分配列表；不因净额为0就宣称收退两边均已对平。

## 维修与管理边界

`LOCK_MAINTENANCE` 只锁定房源、日期和原因；正式结果给 maintenanceLockId。`RELEASE_MAINTENANCE` 完整释放对应区间，保留历史。回读该区间库存/房态，核对具体床位和父房互斥变化；不生成住宿人、订单、会员或现金事实。

账号、密码、密钥管理和站内助手仅网页登录。清洁未启用，内部权益派生命令不人工办理。管理员纠错需其真实权限和专属契约，不能通过替换命令或身份规避。

## 专项操作

先查 me，按当前门店和真实授权办理。房型价格 `MANAGE_ROOM_CATALOG`、会员产品 `MANAGE_MEMBERSHIP_CATALOG` 沿用 prepare / commit。先 GET /api/v1/properties/{id}/room-catalog 或 membership-catalog，使用当前版本。历史办卡 `BACKFILL_HISTORICAL_MEMBERSHIP` 读同前缀 membership-versions。已有会员订单补转在原升级输入填 existingMembershipOrderId，另需 `REPAIR_EXISTING_MEMBERSHIP`、会员收款和退款权限，核对转入金额、首晚、期限和权益。

独立接口用 `business 操作名 --target '标识JSON' --input '请求体JSON'`。门店自动填入，其他标识用路径参数原名。无标识省略 --target。按 OpenAPI 核对请求。除试算和核销预览外，明确授权后加 --confirmed。提交一次，断连先查结果，不换请求号或盲重试。

- `ROOM_RATE_TRIAL` 只试算未发布的房价，不保存。
- `MANAGE_WECHAT_BOOKINGS` 另需建单权。查本店 member-bookings、member-interactions 和 bookings 对应的 units，按 id 确认房源或拒绝，回读状态与订单。`MANAGE_WECHAT_BINDINGS` 另需建会员权，按 member 查绑定，只能核实后用当前 bindingId 解除。管理员 `MANAGE_MEMBER_NOTIFICATIONS` 先查 member-notifications 再按版本提交已核对的规则。
- 管理员 `DELETE_MEMBER` 先 GET /api/v1/members/{id}/deletion-preview?propertyId=…，核对 canDelete、版本、未用权益和冲销影响。提交同名 action、targetId、expectedVersion、固定 requestId、reason、confirmation=true，涉及误录收款须额外明确确认。回读会员状态，删除不退款。
- `RECONCILE_ORIGINAL_BILL` 另需收款权，目标 orderId 和 billId。查原单 unreleased-reversals 和对应 review，管理员可用 REQUEST_REVIEW 指派独立复核人。员工仅处理指派给自己的合规单。先 mode=preview，核对整笔回原单的金额、欠款和原始份额，再原样带 ticket、mode=execute、confirmation=true，回查核销回执及余额。不要替代逐笔释放。
