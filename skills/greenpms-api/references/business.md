# API 执行与回读索引

先取 `knowledge 主题ID`。这里仅定位接口、字段和回读证据。其他主题查 `knowledge` 目录。参数不明确时用 `schema COMMAND`，不猜 ID 或业务事实。

| 意图 | 主题 | 接口核对点 |
| --- | --- | --- |
| 找回撤销入住 | `order-search` | orders 的 status 取正文状态码，结合 query、funds 和 beforeId |
| 补录住宿或纠错 | `historical-corrections`、`booking` | 按原单状态区分新建补录和原单履约，查 `COMPLETE_STAY` |
| 升级或补转 | `membership-conversion` | 核对主住客资料及 `CORRECT_ORDER_OCCUPANT`，更正后重读原单 |
| 真实收退漏记 | `refund-reconciliation`、`refunds` | 同查 `RECORD_COLLECTION`、`RECORD_REFUND`、退款动作和 refundReconciliationAvailable |
| 缩住、提前离店、余款 | `stay-changes`、`retained-create` | 见下方提前离店 |
| 收款分配、冲销 | `payment-allocation`、`reverse-facts` | 核对原流水与分配事实 |
| 会员住宿、办卡 | `member-stay`、`membership-sale` | 按明细核对权益和会员订单 |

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

先读目标订单详情的 `allowedActions`（包括 enabled、disabledReason）、effectiveArrangement.businessDate、订单/Stay 状态和 fulfillment。按禁用原因处理，不换命令规避。

| 意图 | 命令与结果 |
| --- | --- |
| 报价和建单 | `quote` 执行 `CREATE_QUOTE`，再以 quoteId `CREATE_ORDER`；成功后读取新 orderId、日期、房源、金额和状态 |
| 入住/普通退房 | `CHECK_IN` → CHECKED_IN/IN_HOUSE 和入住事实；`CHECK_OUT` → CHECKED_OUT/COMPLETED 和退房事实。日期/状态不符时依服务端反馈处理，不用普通退房代替缩住 |
| 预订改期/续住/缩住 | `RESCHEDULE_STAY` / `EXTEND_STAY` / `SHORTEN_STAY`；同一订单的新日期、当前计价和生效库存。按 completionMode 区分继续在住与已退房 |
| 换房 | `MOVE_UNIT`；核对生效日后的目标房间、此前历史安排和金额/权益变化 |
| 同住人 | `MANAGE_ORDER_OCCUPANTS`；核对增删目标和人数，主要入住人不可作为普通同行人删除 |
| 调价 | `REPRICE_ORDER`；确认授权的目标金额，核对当前合同金额 |
| 取消/未到 | `CANCEL_ORDER` / `MARK_NO_SHOW`；核对终止状态和库存释放。未到受门店时间门槛限制 |
| 撤销误入住 | `REVOKE_CHECK_IN`；必须真实确认未使用房间，再核对撤销状态与保留的原入住记录 |
| 补齐漏记的已完成住宿 | `COMPLETE_STAY`；须确认实际完成事实，回读入住/退房履约都存在且仅一次，不编造实际发生 |

`CREATE_ORDER` 和 `COMPLETE_STAY` 的确认原因由执行器从预览 effect 中原样确定，预览输出 `confirmationReason`。这几类提交省略 `--reason` 即可：普通建单使用 `CREATE_STANDARD_ORDER` 和空 note；补录建单使用 `BACKFILL_STAY` 及锁定补录原因；临时换类建单使用 `TEMPORARY_OTHER_ROOM` 及锁定安排原因；`COMPLETE_STAY` 使用 `COMPLETE_STAY` 及预览的 `reasonNote`。传入不同文字会在本地拒绝，预览仍可使用；改为省略 `--reason`，无需重新预览。原因原文已在预览中确认，不要在正式提交时补写一段新总结。`--confirmed` 仍要求员工意图覆盖效果和必要业务事实。

普通付费建单若省略 `bookingChannelCode` 后收到明确的渠道校验错误，按已核实的订房渠道补齐后再新建预览；渠道不明时先核实，不编造渠道订单号。`PREVIEW_UNKNOWN` 若附有明确的 HTTP 400 校验拒绝，按错误正文处理；只有预览响应丢失时才用同一状态文件与相同输入重放。关联已有收款前，核对流水归属、可分配余额和订单差额；建单与关联后分别回读，不把已预订误报为已入住。

会员住宿报价被拒时按 `member-stay` 核对安排、库存和确认事实。全额权益建单不填渠道或渠道订单号，临时跨房型传已确认原因，重新报价并预览，回读预订及入住权益。

### 提前离店

1. 用 effectiveArrangement.businessDate 核对实际离店日，按 `stay-changes` 选命令。
2. 先核对订单 SHORTEN_STAY 和门店权限。若同时要求留存，先核对 me 的该店 RETAIN_ORDER_FUNDS、留存开关、原企微流水可用份额、既有留存、款项归属和客户意向。条件不明先核实。以 orderId 和 newDepartureDate 预览 SHORTEN_STAY，按 `stay-changes` 核实优惠后才传 targetCurrentContractAmountMinor（整数分）和 manualPriceAdjustmentReason。
3. 核对 before、after、businessDate、实住晚数、重算价、净收及差额。未来缩短是 SHORTEN_IN_HOUSE，仍在住。当天和补办均应为 EARLY_CHECK_OUT，确认后回读 CHECKED_OUT、COMPLETED、退房日期和 fulfillment.checkOut。补办回执 fulfillmentTiming 应有 effectiveDate 为实际离店日、recordedBusinessDate 为办理日、recordingMode 为 LATE_RECORDED。禁止再提交 CHECK_OUT。
4. 超收参考额不等于已留存或已退款。若明确留存，用独立状态文件预览 RETAIN_ORDER_FUNDS，传 orderId、sourceFactId（有效原收款份额）、amountMinor、ownerName、ownerContact（联系方式或核验依据）、confirmationNote。核对 remainingBefore 后按授权提交，回读 /api/v2/retained-funds?propertyId=…&orderId=…&status=ALL，核对 retainedFundId 对应的来源、归属和 remainingMinor。不得重复收款或退款。退房成功而留存失败，分别报告，先恢复原回执，只补未成功的步骤。

## 会员与资金

| 意图 | 命令与结果 |
| --- | --- |
| 建会员 | `CREATE_MEMBER`；读取准确 memberId |
| 办卡/收款/纠正/激活 | `CREATE_MEMBERSHIP_ORDER`、`RECORD_MEMBERSHIP_PAYMENT`、`CORRECT_MEMBERSHIP_PAYMENT`、`ACTIVATE_MEMBERSHIP_ORDER`；核对会员订单、实收差额、追加纠正记录及合同/权益。差额按现有规则处理，不私自抹平 |
| 取消空白会员单 | `CANCEL_MEMBERSHIP_ORDER`，核对 VOIDED 和取消记录 |
| 纠正权益余额 | `CORRECT_MEMBER_ENTITLEMENT_BALANCE`；核对当前余额、授权的目标余额及追加台账；旧 expectedAvailableBalance 失效须重新核实 |
| 住宿款转会员 | `CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP`，核对住宿订单、会员、收款来源、产品与补款，回读资金、已消费和剩余权益 |
| 住宿收款/退款登记 | `RECORD_COLLECTION` / `RECORD_REFUND`，按当前 schema 传流水和份额，回读资金事实及剩余可分配/可退金额 |
| 已冲销房费仍被占用，匹配到指定住宿订单 | 使用 `match-lodging 流水号 元金额 目标订单号`。按 `payment-allocation` 核准授权后预览、按原份额逐笔释放、匹配并取回两类回执和两个余额。 |
| 冲正 | `REVERSE_FACT`；确认具体错误事实，核对追加冲正及保留原记录，不将冲正解释为外部退款 |
| 留存/使用/释放/退留存款 | `RETAIN_ORDER_FUNDS`、`APPLY_RETAINED_FUNDS`、`RELEASE_RETAINED_FUNDS`、`REFUND_RETAINED_FUNDS`；确认款项归属和用途授权，核对留存、使用、释放、退款及剩余额度 |

混合流水按 `payment-allocation` 核对份额，回读订单资金事实与差额，再按原流水 ID 核对已分配金额和未分配余额。

会员操作一般回读 `/api/v1/members/{已知memberId}?propertyId={门店}`；memberId 可来自原输入或正式结果，不能把 membershipOrderId 当 memberId。资金操作一般回读对应订单、必要资金事实和留存/分配列表。

## 维修与管理边界

`LOCK_MAINTENANCE` 只锁定房源、日期和原因；正式结果给 maintenanceLockId。`RELEASE_MAINTENANCE` 完整释放对应区间，保留历史。回读该区间库存/房态，核对具体床位和父房互斥变化；不生成住宿人、订单、会员或现金事实。

账号、密码、密钥管理和站内助手仅网页登录。启用范围查 `maintenance` 和实时授权。管理员纠错需其真实权限和专属契约，不能通过替换命令或身份规避。

## 专项操作

先查 me，按当前门店和真实授权办理。房型价格 `MANAGE_ROOM_CATALOG`、会员产品 `MANAGE_MEMBERSHIP_CATALOG` 沿用 prepare / commit。先 GET /api/v1/properties/{id}/room-catalog 或 membership-catalog，使用当前版本。历史办卡 `BACKFILL_HISTORICAL_MEMBERSHIP` 读同前缀 membership-versions。已有会员订单补转在原升级输入填 existingMembershipOrderId，核对 `REPAIR_EXISTING_MEMBERSHIP` 及相关授权，回读转入金额、首晚、期限和权益。

独立接口用 `business 操作名 --target '标识JSON' --input '请求体JSON'`。门店自动填入，其他标识用路径参数原名。无标识省略 --target。按 OpenAPI 核对请求。除试算和核销预览外，明确授权后加 --confirmed。提交一次，断连先查结果，不换请求号或盲重试。

- `ROOM_RATE_TRIAL` 只试算未发布的房价，不保存。
- `MANAGE_WECHAT_BOOKINGS` 按 `wechat-member-entitlements` 核对授权。查本店 member-bookings、member-interactions 和 bookings 对应的 units，按 id 确认房源或拒绝，回读状态与订单。`MANAGE_WECHAT_BINDINGS` 按 member 查绑定，只能核实后用当前 bindingId 解除。管理员 `MANAGE_MEMBER_NOTIFICATIONS` 先查 member-notifications 再按版本提交已核对的规则。
- 管理员 `DELETE_MEMBER` 先 GET /api/v1/members/{id}/deletion-preview?propertyId=…，核对 canDelete、版本、未用权益和冲销影响。提交同名 action、targetId、expectedVersion、固定 requestId、reason、confirmation=true，按 `member-profile` 核对额外确认项，回读会员状态与资金记录。
- `RECONCILE_ORIGINAL_BILL` 按 `payment-allocation` 核对授权，目标 orderId 和 billId。查原单 unreleased-reversals 和对应 review，管理员可用 REQUEST_REVIEW 指派独立复核人。先 mode=preview，核对整笔回原单的金额、欠款和原始份额，再原样带 ticket、mode=execute、confirmation=true，回查核销回执及余额。不要替代逐笔释放。
