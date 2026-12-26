import type { CommandCapability } from "./index.ts";
import type { AccountManagementAction } from "./account-management.ts";

/** Employee-facing operating knowledge. Shipped with the application, never learned from chat.
 * Maintenance contract: docs/operations/assistant-knowledge.md.
 * sources are review pointers, not runtime file reads or links to expose to employees.
 */
export interface AssistantKnowledgeTopic {
  id: string;
  title: string;
  commands: readonly CommandCapability[];
  accountActions?: readonly AccountManagementAction[];
  sources: readonly string[];
  content: string;
  business?: { access: "READ" | CommandCapability; rules: string };
}

// Unmarked topics stay internal. Keep the same text and ordering for Copilot.
function web(text: string) { return { text }; }

function shared(access: "READ" | CommandCapability, ...parts: (string | ReturnType<typeof web>)[]) {
  return {
    content: parts.map(part => typeof part === "string" ? part : part.text).join(""),
    business: { access, rules: parts.filter(part => typeof part === "string").join("").trim() }
  };
}

export const assistantKnowledgeRevision = "2026-12-26.12";
export const assistantKnowledgeBaseline = "1.9.1";

export const assistantKnowledgeTopics: readonly AssistantKnowledgeTopic[] = [
  { id: "wechat-member-entitlements", title: "服务号", commands: ["MANAGE_WECHAT_BOOKINGS", "MANAGE_WECHAT_BINDINGS", "MANAGE_MEMBER_NOTIFICATIONS"],
    sources: ["docs/implementation/spec-role-business-parity.md", "docs/implementation/spec-wechat-member-entitlements.md", "apps/web/src/pages/WechatBookingOperations.tsx", "apps/web/src/pages/WechatNotificationSettings.tsx", "apps/api/src/wechat-member-operations.ts"],
    ...shared("READ",
      `服务号API：预订另需建单权，绑定另需建会员权。服务号「我的权益」用办卡预留手机号和短信验证码自助绑定。旧号停用找门店核实更正。换绑先解除原微信。只查本人间夜、床夜及预留、核销、返还。金额和住客资料不展示。随时可预订住宿。权益不足请联系服务号客服。待排房不占房，`,
      web(`会员→服务号预订与交互`),
      `确认排房后建单并预留权益。我的预订查结果。`,
      `管理员`, web(`在设置→会员通知`),
      `定提前天数（默认60天和30天）和已审核模板。短信签名和模板ID须成对填写或均留空。一次性授权对应一条。交互记录可查发送内容和未发原因，平台受理不能证明送达。`
    )
  },
  { id: "membership-catalog", title: "会员产品", commands: ["MANAGE_MEMBERSHIP_CATALOG"],
    sources: ["docs/implementation/spec-membership-product-management.md", "apps/web/src/pages/MembershipCatalogPage.tsx"],
    ...shared("MANAGE_MEMBERSHIP_CATALOG",
      web(`设置→会员产品：`),
      `管理员新增、行内编辑/复制/停售/恢复；员工不可管理，管理员Token须单独授权。名称、正整数元售价、同类房型、总夜数和月／年期限可设置，间夜与床夜不混用。同范围共享额度，20夜用了5+3剩12。DRAFT也已锁定规格；编辑只影响新订单，停售不影响老会员。补录须选真实历史版本，无匹配则停止。期限一次加日历月／年，月末取月底，到期日可用。在售看本店目录，未查询不能猜商品或余额。`
    )
  },
  {
    id: "operating-sales", title: "销售额与封账", commands: [],
    sources: ["docs/implementation/october-sales-recognition.md", "packages/db/src/operating-sales.ts", "packages/domain/src/operating-sales.ts", "apps/web/src/dashboard/OperatingSalesPanel.tsx"],
    ...shared("READ",
      `经营概览的经营销售额与收银到账、收退款登记净额是不同指标。企业微信款项只有成功匹配住宿订单后，才按本次实际匹配份额和匹配完成的PMS日期计入；只收到钱不计住宿销售额。会员真实收款成功登记到会员订单时计入已收金额，不等待入住核销或权益生效；权益入住和住宿收款转会员不再加一次，只新增真实补款。渠道以有效房态关联的渠道订单号和应结金额计入，退款另记，款项后来转入企微不重复计入。
历史封账按已经确认的月度基准展示，不假装能拆成逐日收入；期初已计来源未承接时不显示完整合计，不将未知解释成0。跨月补匹配、误录更正与内部转款保留来源，不能重复认定历史已计收入。查看组成明细可追溯订单、会员和事实。没有实时查询依据时请到经营概览核对，助手不编造金额。`
    )
  },
  {
    id: "dashboard", title: "经营概览", commands: [],
    sources: ["docs/implementation/spec-room-status-reliability-and-dorm-stats.md", "docs/implementation/dashboard-current-today-fix.md", "apps/web/src/pages/DashboardPage.tsx", "apps/web/src/dashboard/CommunityPanels.tsx", "apps/web/src/dashboard/ResidenceDuration.tsx", "packages/domain/src/community-metrics.ts", "packages/domain/src/community-identity.ts", "docs/implementation/community-dashboard-v1.md", "docs/implementation/spec-community-resident-metric.md", "docs/implementation/confirmed-inventory-availability.md", "packages/domain/src/dashboard-metrics.ts", "packages/db/src/dashboard.ts", "packages/db/src/dashboard-current.ts", "docs/implementation/spec-payment-allocation-retained-funds.md", "待开发项/QinTopia-PMS-运营主管受控纠错与房态异常修复-实施规格.md"],
    ...shared("READ",
      `经营人数、入住率、住宿量、经营容量及未来可售汇总只计算设置为“计入经营住宿统计”的房源；历史、当前和对比期口径相同，跨房住宿按实际房间和日期分段，不能整单排除。象征性收费宿舍可不计住宿指标；正式门店F栋初始排除，以当前设置为准，不套用其他门店同名楼栋。房态、订单与财务事实仍保留，今日新增订单、今日登记金额、住宿欠款、客户留存和现有经营销售额不随住宿统计开关删减。
`,
      web(`主导航“经营概览”（/dashboard）需门店READ权限，只读。说明浮层无“关闭”按钮；移出图标及浮层、点外部、按 Esc 或移走键盘焦点即收起。“共居经营看板”的“当前现场”显示总在住、居民、今日经营销售额和今日登记金额；今日新增订单、待到店/待离店、住宿欠款和客户留存待用收纳在当前待跟进区域。名词解释均通过说明图标悬浮查看，均不随历史日期变化，欠款和留存不在历史概览重复显示，再看“每天，有多少人在这里”历史趋势与“来过，留下，再回来”居住变化。点击新入住、连续续住、回访复购、即将到期、提前离店查看可追溯记录及人数；超过一页可翻页，点击带左箭头的“返回居住概览”按钮回到变化概览。`),
      `实际住宿天数分布分“当前在住”（按人）和“所选期间全部”（按人次）：前者统计今天仍在住的人，从本次连续入住到今天实际住过的夜数，不随顶部历史日期变化；后者统计所选期间实际住过的全部连续住宿，包含截至统计截止日仍在住或已离店的住宿，不含仅预订未入住。统计截止日取所选结束日与今天中较早的一天：已在截止日前离店的累计完整夜数，其余从连续入住累计到截止日，而不是只算范围内的夜数，也不把截止日之后的实际住宿倒灌历史。离店日不计入住，因此期间首日已离店的不纳入；截止日当天入住计0晚。纯未来区间没有已发生住宿。两组可重叠；历史期间全部不一定包含今天才入住的人。同一人离店后再来分别计次；无空夜续住/换房连续累计。页面标明当前截止日、住宿期间及统计截止日。两者统一为六档：不足1周（≤6晚）、1–2周（7–13晚）、2–3周（14–20晚）、3周至1个月（21–30晚）、1–2个月（31–60晚）、超过2个月（≥61晚）。月按固定30晚划分，仅合并展示，不改变实际夜数或业务长短住定义；住宿时长使用已有住客登记ID和完整有效住宿时间线自动计算，不要求补录证件号，也不增加逐条人工核对步骤。原单续住和换房保持登记、从原入住起点累计。现阶段没有Agent OS人员ID，按用户确认的昵称优先、姓名辅助做模糊匹配，自动关联同店跨单住宿与回访，无需补证件或逐条人工核对。匹配忽略大小写、空格、标点及全半角差异，并容纳小幅昵称写法变化；姓名辅助区分同昵称住客。已提供且明确不同的证件不合并，同单不同住宿人不因复制昵称合成一个人。数量为昵称姓名近似统计，不验证身份，不用于会员归属、资金或权限。昵称和姓名都不可用时仍按单内登记计算时长。仅缺少实际日期、有效住宿时间线或住宿人名单才标资料异常，不能把缺项当0；异常登记不与已统计人数相加。日期资料完整时保留真实零值档；无有效住宿资料时不代表没有人在住。所选期间使用页面顶部日期筛选，当前在住仍固定今天；追加登记缺少实际日期时不沿用订单起点。`,
      web(`“房源与资金”页签依次为资金与欠款（默认）、未来已订、楼栋与房型；楼栋与房型内保留住宿来源结构及“查看免费占用明细”入口；各页签内的补充说明、逐日明细和趋势直接显示，无需点击展开。今日入住计入当前现场，不受历史筛选影响；身份依据不足时显示登记在住人数，标注尚未跨单去重。今日经营销售额汇总已确认业务并扣退款，可查组成明细；不等于收银到账或今日登记收款。`),
      `今日新增订单按门店当天创建的住宿订单计数，含补录，后来取消不会删除新增记录；不是今日入住单数。今日登记金额按PMS登记日汇总企微收款、会员收款、渠道应结、退款和更正，保留正负方向，排除内部资金归属转换；渠道应结属于系统登记的经营财务事实，但不冒充实际现金到账，在明细中单独标注。退款和更正按登记日计入，明细保留原业务日期供对账；非企微交易日到账总额。`,
      web(`两卡下方显示构成摘要，点击可查组成明细。`),
      `无已确认业务显示“今日暂无已确认业务”；企微同步正常且无当天登记、待认领或待核对事实显示“今日暂无金额登记”；异常或尚未成功同步显示同步待核对。worker同步的原始企微流水按首次同步日期展示尚未认领的余额，部分分配只显示剩余份额，退款保留负号；未认领和待核对金额不计入已确认合计。同一明细表可查已确认、待认领和待核对记录，保留原流水、收退款号、发生与首次同步时间、退款及更正关联；不能把不断变化的最近同步时间当登记日。当前人数固定今天；历史日期截至昨日，最多366天；楼栋、房型、来源只筛选住宿经营，不筛门店资金、社区整体人数和未来库存。
`,
      web(`“今天的接待安排”中点“待到店”或“待离店”，明细在该区域下方就地展开，不跳到页面底部；再次点击同项可收起，点击另一项切换名单。每条显示有效住客的昵称姓名及主住客/同行人、房间或床位及楼栋、订单入住与离店日期、已预订待入住或在住待离店状态，并可点“查看订单”。名单不展示证件号，不推断联系方式；缺少登记信息时提示待核对。数量按订单计数，不是人数；待到店仅含今天计划入住且尚未入住的有效预订，待离店仅含计划今天离店且仍在住的订单，遵循经营住宿范围和门店READ权限，不随历史日期变化。展开名单不办理入住或退房，待离店不等于已经退房。
点击“今日新增订单”“住宿欠款余额”或“客户留存待用”，在三卡正下方共用通栏面板就地展开；同项收起、异项切换，不跳页底。今日新增显示住客昵称姓名、房间或床位、住期、订单创建时间和当前状态；欠款显示住客、房间或床位、住期、状态及该订单欠款金额；留存显示资金归属客户、当前可用余额及来源订单对应住客与房间，以记录的资金归属为准，来源订单住客不能自动认定为资金归属客户。新增与欠款明细可点“查看订单”，留存明细可点“查看来源订单”；缺项明确提示待核对。仍按创建日计新增订单，欠款与留存仍按原公式展示当前余额，读取权限不变；展开明细不办理收款、退款或使用留存。
`),
      `住宿含入住日、不含离店日。经营入住率沿原销售单元口径：正常应收费已履约住宿（含会员权益、欠款正常订单）为分子，免费单列；独立整房1、单床1、拆床包房按当日有效床数折算，不改变价格或权益扣减。分母按每天有效销售结构累计，维修、占用、免费不减分母。房源版本变动只影响生效日期以后；经用户确认的补录房源按版本化历史使用依据计入相应日期，不能把系统录入日当开业日，也不能推断确认依据之前的规模；经营范围内记录不足显示—，悬停日期汇总可查看说明，不用当前房源规模倒填历史。楼栋和房型分列，“付费住宿量占比”是当前筛选范围内本行收费住宿单元夜/全部收费住宿单元夜，不是金额占比。
`,
      web(`“逐日住宿数据”表按住宿日、“逐日资金数据（元）”表按登记日从近到远排列，最新日期在最上方；两表列标题与对应单元格居中对齐，上方趋势图仍按时间从早到晚展示。“未来已订”和“楼栋与房型”的数据表采用七列等宽布局，标题与内容居中、上下留白一致，底部合计对应原列；窄屏可在表内横向滚动。“逐日人数与统计依据”表也按日期从近到远排列，最新日期在最上方，人数趋势图仍按时间从早到晚展示。付费住宿量占比仅显示百分比，不显示绿色条。`),
      `“质量”表示当前筛选范围内当天住宿记录的可核对状态：“完整”表示系统未标记待核对住宿记录；“部分可核对”表示有住宿时间线、履约或历史房源销售结构依据缺项，已知住宿量仍保留。此状态不代表满房、人工审核通过或全部业务数据准确；容量依据单独判断，即使显示“完整”，容量也可能因缺少依据显示“—”。
证件号为空不表示没有住客。跨订单身份依据不足时，当前现场及整段人数趋势可改为明确标注的“登记在住人数”：按稳定住宿人登记ID在同日去重，保留付费、义工、接待分类，曲线全段使用同一登记口径，日均为登记人数合计除以天数。登记口径尚未跨订单合并同一住客，不能冒充本期去重接待人数，也不能用于猜续住或复购；缺少实际登记名单或日期时仍给具体原因，不补成0。
人数按实际登记住客及昵称姓名匹配结果同日跨单近似去重，不用订单数或销售单元数代替人数，也不以共用手机或下单会员替代住客。缺资料时只能说明可核对部分；当前未登记访客不属于在住人数。同一已关联住客的收费/免费分类冲突不抹掉已知总人数，只将该住客分类待核对。住宿人撤销登记不等于真实离店；历史日期缺项只影响该住客和对应日期，不清空同单其他住客。追加登记时间不自动当作入住时间；当前登记可确认时保留当前人数，历史天数仍待核对。单个房源某天销售结构缺项只排除该天未知住宿量，保留其他可核对日期；比例须标明已核对部分。免费按义工、接待和缺分类记录解释。趋势是实际在住历史，不是未来预测。总在住人数包含短住、长住、会员、免费和付费的实际在住人；`,
      web(`“逐日人数与统计依据”的表格、待核对说明及订单核对入口始终展开显示，无需点击展开；长表保留滚动查看，免费分类的展开/收起切换仍保留。`),
      `
“当日居民数”表示当天有效付费住宿区间内，连续已住满7晚的人与使用付费会员权益的住宿份额的并集，同一住客不重复计数；免费住宿不计入居民。社区总人数、居民、在住会员及当前住宿天数均按入住日计入、退房日期当天不计入；即使尚未办理退房，退房日和逾期日也不计当天社区人数，已完成续住或换房则按新有效安排继续统计。房态和退房办理仍按正式业务状态处理，不由看板统计修改。在住会员按当日实际使用付费会员权益的有效住宿统计，每笔订单每日最多计1人，不要求确认住客是会员本人，也不要求为看板补证件。多人同单只将唯一主要住客登记作为这1人的统计代表，与长住去重，同行人不自动全部算会员；会员ID只表示权益来源，不能合并不同代住住客或拼接长住。普通付费住宿中有会员档案但没有当日权益使用，不单独计入在住会员。按已核销权益扣除返还判断，预留、已释放或返还、未来预订不计；成功历史转换追溯核销的服务日按真实事实统计，今天会员过期不抹掉历史使用。点击“查看在住名单”直接看住客昵称姓名、房间住期、会员权益来源和“使用会员权益”依据；没有缺项也可展开。名单缺失、主要住客不唯一、日期或权益事实异常才提示具体资料待核对，不能把缺证件、同名差异或未记录本人关系当作统计障碍。有空夜后重新入住重新累计7晚，不能继承旧长住资格；追加住客不继承订单起始日，换房和无空夜续住保持连续。
同一住客同店无空夜接续新单、延长原单、换房或换房型仍是连续续住；离开后再来属于复购。已住时长累计实际完成夜数，不计未来预订夜；不设置长短住门槛。记录计数不等同去重人数。“回访复购”按再次入住记录条数统计，不是去重后的回头客人数：同一人回来两次计两条；同单同日且住宿时长相同的多人可合为一条，人数见详情。再次入住日期落在所选期间才纳入，此前住宿可以在期间之外；仅预订未入住不算回访。“未来7天到期”只看已确认离店，不把尚未确认的续住当事实。
提前退房复用有效原业务事件、原计划日期及真实原因；仅缩短计划、撤销入住或撤销退房不算有效提前离店；换房接单仍连续住着不当作社区流失。提前退房用于回访原因分析，不自动推断不满意，也不把提前晚数当损失收入。
未来曲线表达已确认的付费、免费和维修占用，可选14/30天和具体日期，剩X间/Y床来自正式库存查询。历史统计证据不全不能清空当前正式库存结果；存在占用分类缺项要说明，不冒充完整预测。不设置安全线、阶段目标、健康评分或社区参与贡献。
来源结构不显示“历史未记录”，但来源未知不是历史日期，不能据此删掉有效订单。资金仍按PMS登记时间、币种分别显示，非银行到账；`,
      web(`“收款、退款与更正”的图表和逐日表均按元展示，逐日表与图表悬浮提示保留两位小数；柱状图收款向上、退款向下，更正按正负方向显示；退款悬浮提示和明细表仍展示退款金额本身，不重复取负或改变净额计算，`),
      `底层仍按整数分计算，不同币种不混加，待核对净额不填零；旧错误会员收款冲销计更正；内部留存划转和转会员不新增现金。未知来源进入待核对并隐藏对应净额，不伪装财务收入。普通冲销计更正，不当作退款；管理员重建新链只计有独立证据的真实差额，不把旧错误金额转入新链。补录不证明当前真实收钱。住宿欠款沿用逐单正差额，不用另一单多收抵销；留存待用是已有资金余额，开关关闭也不清零。今日待退不等于今晚不可预订，能订不代表现在能入住。刷新明细核对最新事实。月初“本月至昨日”不可用，因为本月尚无完整营业日。`,
      web(`助手没有经营概览实时统计查询工具，不能根据搜索前20条订单推断全店结果。`)
    )
  },
  {
    id: "workspace", title: "工作区与权限", commands: [],
    sources: ["apps/web/src/session.tsx", "apps/web/src/ui.tsx", "docs/operations/agent-command-protocol.md", "packages/domain/src/command-permissions.ts"],
    ...shared("READ",
      `确认门店，切换后重查；数据权限以当前门店为准，只读账号不能写入。`,
      web(`按钮不可用按页面说明核对权限、订单状态、开关或未完成操作，不绕过。`),
      "\n",
      web(`业务变更在正式页面预览并由员工确认；`),
      `预览不是提交成功。结果不明先查订单或恢复提示，不重复登记收款、退款或预订。`,
      web(`恢复期间新操作可能暂时暂停；点击查询原操作结果。`),
      `订单已经生效时不要重新办理；持续“无法核对”请管理员排查`,
      web(`，不要清空浏览器记录来绕过`),
      `。不索要登录密码、API Key、完整证件号。`
    )
  },
  {
    id: "room-status", title: "房态与交接", commands: [],
    sources: ["docs/implementation/channel-refund-readback.md", "docs/implementation/spec-room-status-reliability-and-dorm-stats.md", "待开发项/QinTopia-PMS-房态稳定性欠款与状态显示-实施规格.md", "待开发项/房态30天连续时间轴与超长住宿开发规格.md", "apps/web/src/room-status/RoomStatusGrid.tsx", "apps/web/src/pages/InventoryPage.tsx", "packages/db/src/room-status.ts", "packages/db/src/departure-day-stays.ts"],
    ...shared("READ",
      web(`后台约15秒查房态，办理后更新并保留填写。断网可看旧画面、填表，办理仍需服务端重新核对。日期未载入不能办理。翻月校验失败不会无限自动重试，可以返回今天、改日期或重试。历史资料待核对时只读，权限失效不能绕过，结果未知应查询原回执。
按日期、房型、房号筛选，选空闲日期安排住宿。返回自动读取最新数据，保留浏览位置，不显示选区变化提示，无需点击“刷新房态”。不自动打开订单详情，主动打开或完整订单页点击“返回房态”才展开。安全校验保留，实际操作受阻才提示具体原因及下一步。长住可跨显示区间，助手最多查31晚，不是系统预订上限。
桌面用屏幕最底端的横向滚动条看日期，无需先滚到房间列表底部，上下浏览房源仍使用整页滚动。
“待退”标在最后一晚实际入住的房间或床位。点“待退”看应退订单，点住宿条看对应订单。
`),
      `住宿夜含入住日、不含离店日。待退当晚可订，不代表后客现在可以入住。先让前客正式办理退房，再办后客入住。勿为预订延长前客库存或撤销真实入住。
房态未知、部分加载或失败时刷新核对，不能推断空房、零欠款或已结清。维修、整房床位互斥、在住交接以服务端为准。
渠道全退应结为0，完整退款与计价依据可核对的已退房住宿仍显示已结单，不因合法全退禁用其他订单；缺失或矛盾资料仍须核对。`
    )
  },
  {
    id: "booking", title: "预订与报价", commands: ["CREATE_ORDER"],
    sources: ["docs/implementation/spec-reversed-allocation-reconciliation.md", "docs/implementation/spec-historical-payment-reconciliation.md", "docs/implementation/direct-stay-amount-precision.md", "docs/implementation/channel-amount-precision.md", "apps/web/src/pages/InventoryPage.tsx", "apps/web/src/ui.tsx", "待开发项/QinTopia-PMS-在住升级会员与历史补录-实施规格.md"],
    ...shared("READ",
      web(`房态空格或新建入口`),
      `核对房间/床位、住期、住宿人和类型。手填本单金额最多两位小数，包括企微直订及住宿补录，例如387.50元；本单金额与实际收款是两个字段，都需按真实金额填写，不要取整或改渠道绕过。政策基础价仍按原规则计算，人工调价原因仍必填；会员卡价格及免费零价规则保持不变。普通住宿选订单来源渠道，按需填渠道订单号。渠道不等于收款方式。游牧岛、携程、美团的“本单渠道应结金额”填平台应结给物业的金额，最多两位小数，如277.20元。新建、改期、续住、缩短、换房和更正均保留角分。金额更正需填写原因；已退房的外部渠道订单可追加应结金额更正，不改变退房、库存或历史收退款。取消、未到及撤销入住后不能用更正恢复应结。更正或取消不证明平台已退款。会员住宿选会员算覆盖，勿伪装渠道单。
报价后核对金额、住宿范围和规则，再提交预订；报价、预订、办理入住是不同步骤。价格以当前表单和服务端报价为准，不能由助手凭记忆计算或承诺。
普通非会员 WECOM 新建及更正金额必须大于0；正式免费住宿、会员权益覆盖的合法零现金除外，有会员档案不等于使用权益。免费住宿按正式免费住宿入口填写依据，不伪造一笔现金或企微收款；渠道差额按页面说明处理，不用改订单金额或重复记收款来消除未知差额。`
    )
  },
  {
    id: "order-search", title: "订单与同住人", commands: ["MANAGE_ORDER_OCCUPANTS"],
    sources: ["apps/web/src/orderListNavigation.ts", "apps/api/src/assistant.ts", "apps/api/src/schemas.ts", "packages/db/src/order-list.ts", "apps/web/src/pages/OrdersPage.tsx", "apps/web/src/pages/TodayPage.tsx", "apps/web/src/pages/OrderDetailPage.tsx"],
    ...shared("READ",
      web(`订单页按姓名、房号、状态找单。`),
      `撤销入住选“入住已撤销”(CHECK_IN_REVOKED)，非已取消。无匹配核对门店、关键词和收退款筛选。`,
      web(`助手最多返回20条，可能还有下一页，不能推算全店总数。`),
      "\n",
      web(`房态、工作台可进详情核对日期、住宿、金额、履约和历史。`),
      `工作台待办不自动入住、退房或退款。
整房详情核实主住人与同住关系再维护同住人，不增订占房。住客资料有误须授权更正，勿删历史。`
    )
  },
  {
    id: "workbench-exceptions", title: "工作台异常", commands: [],
    sources: ["docs/implementation/spec-workbench-actionable-exceptions.md", "docs/operations/workbench-exceptions-api.md", "packages/contracts/src/workbench.ts", "apps/web/src/pages/TodayPage.tsx"],
    ...shared("READ",
      web(`工作台→异常：“业务异常”（默认）/“财务异常”。`),
      `业务看逾期未办入住/退房、结束后仍占房/会员天数、订单与住宿状态不一致；财务看订单款项及企微收退款漏记/金额不符。尚无完整夜审。
只列具体未完成事项：正常取消/已标记未到不因状态或原住期纳入。超过到店日仍预订、超过离店日仍在住算逾期，当天待离店不算逾期。
应收不足为欠款；取消/未到/撤销入住多款须核对退款，已登记有效剩余留存除外：净收600元、剩余留存200元，应退400元，已用/已退/已解除不再抵扣。多款、负净额或留存超额待核对，免费/会员抵扣不当现金欠款。
渠道核对应结与成交/更正/退款净额，普通收款为0不等于欠款；全退净额0不报退款异常。资金遗留/资料缺失待核对；PMS登记不证明平台实际到账。
资金和资料异常跨日期持续。同单可出现在两类，各列本类问题，每类只计1笔。角标计待办：业务计订单，财务计订单和企微待办，总数为两类相加；非去重订单数，原因金额不相加。页面/API同源，需门店READ；总数非本页条数，失败/未加载不算零。`,
      web(`助手无实时异常查询，外部另验。`)
    )
  },
  {
    id: "check-in-out", title: "入住与退房", commands: ["CHECK_IN", "CHECK_OUT", "COMPLETE_STAY"],
    sources: ["packages/db/src/orders.ts", "apps/web/src/pages/OrderDetailPage.tsx", "待开发项/房态与订单运营流程分步开发计划.md"],
    ...shared("READ",
      `订单内办理入住或退房，核对日期和安排再确认。预订不等于已入住，到期不等于已退房。入住当天不能提前退房，未使用查撤销入住条件。退房不自动退款或结清，余款到资金区处理。`
    )
  },
  {
    id: "stay-changes", title: "变更住期与换房", commands: ["RESCHEDULE_STAY", "EXTEND_STAY", "SHORTEN_STAY", "MOVE_UNIT"],
    sources: ["apps/web/src/pages/OrderDetailPage.tsx", "packages/db/src/orders.ts", "docs/implementation/catalog-snapshot-fix/README.md", "待开发项/QinTopia-PMS-第4步-4.3-实施规格.md"],
    ...shared("READ",
      `订单内改期、续住、缩短或换房，核对日期、房间、库存、价格和会员权益。续住不重复建单。换房核对房型和生效日，不保证免费。锁定政策按有效住期重算，冲突或过期刷新预览。
普通企微直订在住单`,
      web(`从房态或订单详情选“调整退房日期”，`),
      `填实际离店日和原因。须晚于入住、早于原退房日。已到或超过原退房日也可补办。会员、免费和外部渠道不可跨日补办。原人工优惠不自动沿用，需优惠手动调价填原因。核对实际离店日和办理营业日后确认，无需重复退房。核实归属和意向后另办“登记客户留存”。`
    )
  },
  {
    id: "cancel-no-show", title: "取消与未到", commands: ["CANCEL_ORDER", "MARK_NO_SHOW"],
    sources: ["apps/web/src/components/OrderLifecycleActionDrawer.tsx", "docs/implementation/spec-payment-allocation-retained-funds.md"],
    ...shared("READ",
      web(`在订单详情选择取消订单或标记未到，填写原因，核对影响并确认；可用状态以该订单页面为准。`),
      `取消订单不会自动退款，也不会自动释放原流水供别的订单使用。
取消后已有收款继续保留。按客户真实意向分别办理实际退款登记或客户留存；不要把已取消误当作资金归零、退款完成。会员权益的占用、释放或已消费处理以预览为准，不承诺取消后所有已用权益自动恢复。`
    )
  },
  {
    id: "revoke-fulfillment", title: "撤销入住或退房", commands: ["REVOKE_CHECK_IN", "REVOKE_CHECK_OUT"],
    sources: ["apps/web/src/components/OrderLifecycleActionDrawer.tsx", "待开发项/spec-revoke-checkout.md", "packages/db/src/orders.ts"],
    ...shared("READ",
      `撤销入住只在系统允许的入住当天、确认房间未被实际使用并填写原因时办理。它不是恢复为原预订的通用按钮；按当前预览核对终结订单、金额、库存及权益影响，需要继续预订时不要假定原预订已恢复。
撤销退房是管理员受控纠错：填写原因并核对恢复的在住状态、原住宿安排、费用及权益；原收退款事实不因此改变。恢复存在房间冲突、权益不足或后续变更时会被阻止，不能绕过守卫。`
    )
  },
  {
    id: "pricing", title: "调价与收款", commands: ["REPRICE_ORDER"],
    sources: ["docs/implementation/spec-historical-payment-reconciliation.md", "docs/implementation/direct-stay-amount-precision.md", "docs/implementation/channel-amount-precision.md", "apps/web/src/pages/OrderDetailPage.tsx", "packages/contracts/src/assistant.ts"],
    ...shared("READ",
      `外部渠道应结金额支持精确到分，例如277.20元；已退房的游牧岛、携程、美团订单可追加金额更正，保留原值、原因和历史，不改变退房与库存。已取消、未到及撤销入住订单不能通过调价恢复应结金额。普通企微住宿的本单金额、更正金额及后续住宿变更支持最多两位小数；不是只有企微实收金额支持角分。调整金额填约定金额和原因，核对新旧金额与已收差额后确认。调整金额不等于办理收款或退款，不抹去资金事实。金额或币种不清楚时先查订单，不猜测。`
    )
  },
  {
    id: "payment-allocation", title: "房费分配", commands: ["RECORD_COLLECTION", "RELEASE_REVERSED_LODGING_ALLOCATION", "RECONCILE_ORIGINAL_BILL"],
    sources: ["docs/implementation/spec-role-business-parity.md", "docs/operations/lodging-payment-release-and-match.md", "docs/implementation/spec-reversed-allocation-reconciliation.md", "docs/implementation/spec-historical-payment-reconciliation.md", "docs/implementation/spec-payment-allocation-retained-funds.md", "apps/web/src/components/OrderFundsFormDialog.tsx", "apps/web/src/components/ExternalPaymentPicker.tsx", "apps/web/src/components/UnreleasedReversalReview.tsx"],
    ...shared("READ",
      `同店企微直订启用来源、分配后逐单预览确认。会员收款整笔独占。
本物业可写管理员须有收款和冲销权限，可单人纠正本人历史误录。`,
      web(`原单“核对已冲销的企微收款占用”→查看释放影响→本人申请或确认只释放本笔。`),
      `申请编号关联登记、冲销回执，资金尚未释放。逐笔授权退回原流水，回执记经办账号。重试或冲销时已释放均返原回执。
`,
      web(`目标单“收款”选同一流水。`),
      `刷新核对欠款、可分配余额，给释放和收款回执。管理员Token另授释放权，凭流水号、金额、目标订单号可逐笔释放并匹配。整笔核销需收款权，Token另授核销权。管理员可办理或指派，普通员工仅限被指派的独立复核人。整笔核销回原单须核对全部旧登记及等额冲销，再查回执及欠款，勿重复收款。
混合流水先确认拆分与归属，只分房费，不抬价或挂超收。按真实合同金额及份额分配，串单勿调零或改免费/权益。历史归属及已退房零价错误交管理员核对，助手不承诺已修复。同流水A单400、B单600元，多单同理。现金、银行凭据登记，核实同名。`
    )
  },
  {
    id: "refund-reconciliation", title: "收退款补记", commands: [],
    sources: ["apps/web/src/pages/OrderDetailPage.tsx", "docs/implementation/spec-refund-business-reconciliation.md", "apps/web/src/components/OrderFundsFormDialog.tsx", "packages/db/src/wecom-refund-reconciliation.ts"],
    ...shared("READ",
      `跨日期保留未处理项。收款与退款分别逐笔对平，净额相等不代表已对平；同步延迟不能解释为无异常，只读核对不自动登记或发起退款。
取消/未到/撤销入住勿指引直接收款。补记含退房单，需收款和退款两项权限、启用分配和来源，有入口才`,
      web(`在原单退款页`),
      `一起补齐真实收退款，不恢复订单、不改变住宿、计价或库存。优先已有可退原款补退款；另有漏记份额才补原款，按本单份额。收1000退1000保留两笔。`
    )
  },
  {
    id: "refunds", title: "退款登记", commands: ["RECORD_REFUND"],
    sources: ["docs/implementation/channel-refund-readback.md", "docs/implementation/october-sales-recognition.md", "apps/web/src/components/ChannelRefundForm.tsx", "docs/implementation/spec-payment-allocation-retained-funds.md", "apps/web/src/components/OrderFundsFormDialog.tsx", "apps/web/src/pages/OrderDetailPage.tsx"],
    ...shared("READ",
      `渠道使用原订单的退款入口，填写真实平台退款单号、本次应结减少金额、退款业务日期和说明；日期默认门店今天，已封账月份不能重复补登记。即使订单取消后合同为0，原成交有可退余额仍可登记退款；不发起平台退款，不改变住宿或库存。误录可撤销并填原因，有后续金额变化先核对；保留原成交、退款和计价历史。部分退款、全额退款及撤销均可追溯；退款形成零应结不等于允许普通企微新建或改价填0，也不证明平台实际到账。
`,
      web(`订单详情登记收退款遇临时读取失败，保留草稿，等恢复再核对，勿重复登记。`),
      `直订在原订单记录退款，选择本单可退原收款份额及实际成功退款流水，核对方式、金额、原因后确认。企微须关联正确原交易与独立退款号；先外部实际退款，再登记PMS。分配启用后可按各单份额登记合并退款，不能超过退款流水剩余额度或原款可退额。退款不恢复原收款可分配余额。例如原款1000分A400+B600，B取消实际退600并登记，A仍400，现金净额400元，不能再拿600元给C。未归属成功退款冻结来源普通新增使用与释放，不能冲销绕过；已留存部分走留存退款入口。`
    )
  },
  {
    id: "retained-create", title: "登记留存", commands: ["RETAIN_ORDER_FUNDS"],
    sources: ["docs/implementation/spec-payment-allocation-retained-funds.md", "apps/web/src/components/RetainedFunds.tsx", "packages/db/src/retained-funds.ts"],
    ...shared("READ",
      `留存款是已经收到的订单资金留给客户以后使用，不是充值钱包，不新增现金收入。来源限于已取消、未到或已退房的普通直接住宿订单中经核实、未占用的多余企微款项；不是任意会员款、现金或银行收款都能留存。
`,
      web(`打开来源订单，在“客户留存与资金归属”选择“登记客户留存”，选择可留存原资金，填本次金额、款项归属客户、联系方式/核验依据及确认说明，勾选已核实款项归属及客户意向，继续核对并确认。`),
      `
例：1000元已分A400、B600，B取消后600元仍在B，不会自动转成公共余额；客户同意保留时在B登记留存600元。不得凭同名、付款昵称或代订人名字自动认定所有权。`
    )
  },
  {
    id: "retained-use", title: "使用留存与代订", commands: ["APPLY_RETAINED_FUNDS"],
    sources: ["apps/web/src/pages/OrdersPage.tsx", "apps/web/src/components/RetainedFunds.tsx", "packages/db/src/retained-funds.ts"],
    ...shared("READ",
      web(`订单页“资金视图”选“客户留存待用”，按客户、联系方式或来源订单搜索。查已用完等记录勾选“包含已处理历史”。来源订单详情展示原留存、已用、已退、已解除及剩余金额。`),
      "\n",
      web(`使用时打开目标住宿订单，在“客户留存与资金归属”选择“使用客户留存款”，搜索并选中正确留存记录，填写本次金额和使用授权说明，核实归属并确认。`),
      `目标必须是同一门店的其他可收款普通直接住宿订单，当前允许预订、在住或已退房状态；不能用到来源订单自身或任意会员订单。
允许经授权代订，但必须记录款项归属人的授权，不能凭同名自动扣款。例：B留存600元，授权用于C400元后，剩余200元。系统记录来源转出和目标转入，不新增现金收入，转出也不是退款。
C以后取消，不会自动恢复B已用的400元；应在C按符合条件的退款或再次留存流程处理。`,
      web(`助手当前不能直接查询留存清单或实时余额，只能说明步骤并打开订单页/具体订单；不要编造剩余额度。`)
    )
  },
  {
    id: "retained-refund-release", title: "留存退款与解除", commands: ["REFUND_RETAINED_FUNDS", "RELEASE_RETAINED_FUNDS"],
    sources: ["docs/implementation/spec-payment-allocation-retained-funds.md", "apps/web/src/components/RetainedFunds.tsx"],
    ...shared("READ",
      `退回剩余留存：到来源订单的留存记录选择“登记留存款实际退款”，选择已成功且关联原交易的真实退款流水，填写本次金额及原因，核实客户意向后确认；系统只登记已发生退款，不发起实际退款。例：600元留存已用于C400元，剩余200元真实退款并登记后留存归零；不能再退已使用的400元。
误标留存：在来源订单选择“解除留存”，只解除未使用部分并填写原因。解除后回到来源订单待处理，不成为公共可分配余额，不代表退钱给客户；已使用部分不能直接抹掉。关闭留存功能也不会释放历史预留，已有历史仍应可查。`
    )
  },
  {
    id: "reverse-facts", title: "资金更正与撤销分配", commands: ["REVERSE_FACT"],
    sources: ["docs/implementation/spec-payment-allocation-retained-funds.md", "apps/web/src/pages/OrderDetailPage.tsx"],
    ...shared("READ",
      web(`原单点“冲销”，选记录、填原因，确认前不记账。`),
      `只撤销本单所选登记的匹配，以确认页金额为准。例如本单占88元，只能重配88元，不退款。现金或没有匹配的登记只更正本单。真实退款只撤销退款匹配，不收回钱，原收款可用额不增加。有退款、留存、转会员或待核对退款占用时不能直接撤销；依据变化须重核。旧接口普通冲销不撤销匹配；历史补办在原单另办。`
    )
  },
  {
    id: "member-profile", title: "会员档案", commands: ["CREATE_MEMBER", "CORRECT_MEMBER_PROFILE", "DELETE_MEMBER"], accountActions: ["DELETE_MEMBER"],
    sources: ["docs/implementation/member-directory-overview.md", "docs/implementation/spec-step-2a-member-directory.md", "待开发项/QinTopia-PMS-会员资料字段调整-实施规格.md", "待开发项/QinTopia-PMS-第9步-9.6-账号管理与误建会员删除-实施规格.md", "apps/web/src/pages/MembersPage.tsx"],
    ...shared("READ",
      `会员列表按最近加入本店的时间排序，与购卡、消费时间无关。左侧列每份会员权益的状态、剩余夜数及到期日，不混加不同权益。待发放显示—，到期或作废不可用，无订单显示未购买。余额已扣除冻结占用，办理时实时核对。`,
      web(`桌面右侧默认展开首位会员详情，点名单切换，搜索与分页仍可见。手机返回名单保留搜索、分页和浏览位置。`),
      `
建档前按姓名、昵称、手机号或微信号搜索。手机号查重，证件号可选；同名须核实。建档不产生住宿权益。档案可查合同、余额、收款和关联住宿。资料有误用“修改会员记录”，需权限、原因及核对，勿另建档。
管理员可删除无业务或已办卡但从未核销的误建会员。先取消预订；误录收款须额外确认，追加冲销并作废未用权益，保留历史。历史核销、住宿转会员等禁止关联会阻止删除；实际收款退回须办理退款。`
    )
  },
  {
    id: "membership-sale", title: "会员订单与收退款", commands: ["CREATE_MEMBERSHIP_ORDER", "RECORD_MEMBERSHIP_PAYMENT", "RECORD_REFUND", "CORRECT_MEMBERSHIP_PAYMENT", "ACTIVATE_MEMBERSHIP_ORDER", "CANCEL_MEMBERSHIP_ORDER"],
    sources: ["docs/implementation/spec-private-bath-shared-membership.md", "docs/implementation/spec-cancel-empty-membership-order.md", "docs/implementation/spec-step-2b-membership-orders.md", "apps/web/src/pages/MembersPage.tsx", "docs/implementation/spec-payment-allocation-retained-funds.md"],
    ...shared("READ",
      `会员档案建单，核对在售产品房型、权益、价格、期限，调价填原因。企微收款整笔独占。原通用会员2800元、共享30间夜和一年期限按快照，不自动转换旧会员。
净收为正另办生效，差额不自动改价或结清。
有会员收款和退款登记权限，点原收款下“匹配退款”，核对单号、金额、净收及差额。仅整笔匹配已成功且未占用的原单退款。净收扣除已匹配退款，不再次退款、不改权益或升级规则。升级转入款不可匹配。
原卡用完且已退房可续购，仅预订冻结时不能续购生效。保留原合同和消费记录，新卡独立计期。调价不改变发放数量。
待生效、从未有任何收款记录且无合同权益才可“取消订单”，填原因确认。收款已冲销为零也不属于空白订单。取消留痕，不影响其他正常订单及核销，不能用删除会员或撤销错卡代替。
错款用“更正企微收款”，已匹配退款的原款不可更正。无通用会员退费，勿用住宿退款或留存代替。`
    )
  },
  {
    id: "member-stay", title: "会员住宿与余额", commands: ["CORRECT_MEMBER_ENTITLEMENT_BALANCE"],
    sources: ["docs/implementation/spec-private-bath-shared-membership.md", "docs/implementation/spec-step-2c-member-balances-and-stays.md", "待开发项/QinTopia-PMS-会员临时安排其他整间房型-实施规格.md", "apps/web/src/pages/MembersPage.tsx"],
    ...shared("READ",
      `核对房型、日期、权益和补差。预订冻结，入住核销，按覆盖结果减免。
原30夜通用会员在独卫标间与独卫大床每间每晚扣1间夜；例如标间5晚加大床3晚，共用8间夜、余22，不是各有30夜。其他规格按订单快照扣夜。两房型正常入住与换房不需临时安排原因，不重发权益或重算有效期。其他房型仍按原规则核对。
覆盖不足时查看逐段覆盖和未覆盖部分报价；权益重叠先核实，助手不指定扣减顺序。有更正权限的员工在会员权益区填目标余额和原因，核对提交。临时跨房型也可更正，余11间夜补1晚填12，追加流水保留原核销。临时订单不能续住或再次换房。
临时安排其他整间房：房态选空整房、建单选会员，勾选临时安排并填原因；唯一有效整房权益须覆盖全部日期，每晚扣原权益1间夜，只占实际房间，不加差价、不改未来适用房型。余额不足不回退现金补差，不用于床位与整房互换、不新增审批。`
    )
  },
  {
    id: "membership-conversion", title: "住宿升级会员", commands: ["CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP", "REPAIR_EXISTING_MEMBERSHIP"],
    sources: ["apps/web/src/pages/OrderDetailPage.tsx", "docs/implementation/spec-step-2b-membership-orders.md", "docs/implementation/spec-private-bath-shared-membership.md", "待开发项/QinTopia-PMS-在住升级会员与历史补录-实施规格.md", "待开发项/spec-cross-room-membership-upgrade.md", "待开发项/spec-8-6-wecom-net-transfer-after-refunds.md", "docs/implementation/spec-payment-allocation-retained-funds.md"],
    ...shared("READ",
      web(`房态或订单详情→`),
      `升级会员（企微普通在住/已退房）。主住客缺手机号先更正，无权请管理员在本单补齐再升级，勿称已通知。补齐不代表升级成功。有权补齐后继续核对，缺档先建档，按最终预览确认。住宿首晚起算，核销全部服务日。差额选真实企微新流水，按办理营业日登记。过期重载；结果未知先查回执，勿重复办理或收款。
房段全部属于所选在售产品的适用房型时按普通匹配升级，无需确认临时安置。
跨房型保留实际房间，不是要求先换房。限在住连续的整房时间线及整房会员，权益须足。超范围且发生过房型变更须确认前期临时安置并填原因，目标会员房型至少出现一段。跨房型升级后延长、换房和历史房间安排纠错被阻止，不能自动套用普通会员续住说明。
生效未用卡，同店同人同房型已退房企微整款恰补差额，限管理员，Token另授补转权（升级、会员收退款权限）。无退款未调价、单人单段：`,
      web(`会员订单差额处点“补办会员升级”，`),
      `选原住宿核对转入、首晚起算的新期限及逐晚核销。已匹配退款限一晚，管理员通过专项接口核对补转，按原服务日核销一晚，原卡期限不变。不重复收款或开卡。
企微净款全转留痕，成交价≥转入额。零转入无流水，转入不是再次收款。拆分收款或内部划转来源禁止转会员，禁转留存、已退或已转款，改价或部分撤销不替代完整撤销。`
    )
  },
  {
    id: "historical-corrections", title: "补录与纠错", commands: ["CORRECT_ORDER_OCCUPANT", "CORRECT_HISTORICAL_STAY_ARRANGEMENTS", "CORRECT_MEMBERSHIP_EFFECTIVE_DATE", "BACKFILL_HISTORICAL_MEMBERSHIP", "VOID_ERRONEOUS_MEMBERSHIP_AND_RECONVERT_STAY"],
    sources: ["apps/web/src/pages/OrderDetailPage.tsx", "docs/implementation/spec-step-2b-membership-orders.md", "docs/implementation/spec-private-bath-shared-membership.md", "待开发项/QinTopia-PMS-在住升级会员与历史补录-实施规格.md", "待开发项/QinTopia-PMS-运营主管受控纠错与房态异常修复-实施规格.md", "apps/web/src/pages/MembersPage.tsx", "apps/web/src/pages/OrdersPage.tsx", "apps/web/src/components/OrderOccupantCorrectionDialog.tsx"],
    ...shared("READ",
      `补录用于补进真实漏记业务，不是改写已有订单。`,
      web(`房态→补录住宿，`),
      `录入真实历史日期，核对价格/权益/资金依据。已完成免办入住退房、不计在住，跨今天记在住。原单可收款才补记。逾期在住确已退房可补记。错误预订的完成住宿需填写真实依据、核对完整履约与权益影响，不能对所有历史订单普遍补办入住/退房。
`,
      web(`有权在订单“更正资料”补手机号。`),
      `更正住客/历史住宿安排/会员生效日、会员补录/误办转回住宿按权限`,
      web(`从订单或“修改会员记录”`),
      `填原因核对确认，勿重建。资料变更后旧草稿不能提交`,
      web(`，重新打开表单核对最新资料`),
      `。
保留审计关联，禁SQL改数/删事实/绕过库存或权益检查/用未开放入口。`
    )
  },
  {
    id: "maintenance", title: "维修与尚未启用的功能", commands: ["LOCK_MAINTENANCE", "RELEASE_MAINTENANCE", "COMPLETE_CLEANING"],
    sources: ["apps/web/src/pages/InventoryPage.tsx", "packages/contracts/src/index.ts"],
    ...shared("READ",
      `房态选房间或床位及日期，填原因，核对占用后锁房。`,
      web(`结束维修点“维修/锁房”记录，手机从“异常”看当日任务。`),
      `核对整笔再确认释放，勿删入住。
当前清洁工作流关闭，不指导用“完成清洁”解锁入住。内部占用也不是当前可办理能力。预留命令、历史入口或开发计划不代表已开放。`
    )
  },
  {
    id: "catalog", title: "房型与价格", commands: ["MANAGE_ROOM_CATALOG"],
    sources: ["docs/implementation/spec-room-status-reliability-and-dorm-stats.md", "待开发项/QinTopia-PMS-房型房间床位与价格管理-实施规格.md", "docs/implementation/catalog-snapshot-fix/README.md", "apps/web/src/pages/RoomCatalogPage.tsx"],
    ...shared("MANAGE_ROOM_CATALOG",
      `房间分为“经营单元”和“非经营单元”：经营单元计入经营住宿统计，宿舍等非经营单元不计入经营人数、入住率、住宿量与经营容量。新增房间默认为经营单元。`,
      web(`在设置→房型与价格→房间与床位，点击分类可筛选列表；在房间行内的分类下拉框选择后直接保存，不弹确认窗口、不用填写理由，也不提供整栋批量设置。`),
      `记录分类前后值和操作人，服务端核验权限及保存结果。`,
      web(`手机用下拉框选房型。`),
      `修改分类会重新计算过去和今后的经营住宿统计，房内床位沿用房间分类；不会停用房间或删除订单；入住、真实收退款及收入账本保留。保存结果不明先查原操作，不重复修改。
管理员`, web(`在设置→房型与价格`), `管理房型、房间床位、楼栋顺序及价格；核对销售单位、关联与启停影响后确认，停用保留历史。
价格/房型保留历史快照，修改目录不重算旧单；在住房间改号等须按系统规则提交，不能删订单绕过占用/关联阻断。`,
      web(`助手不能直开房型设置，须从设置手动进入，不能误开AI模型设置。`)
    )
  },
  {
    id: "accounts-tokens", title: "账号与智能体", commands: ["ISSUE_TOKEN", "ROTATE_TOKEN", "REVOKE_TOKEN"],
    accountActions: ["CREATE_STAFF", "RESET_PASSWORD", "CHANGE_PASSWORD", "DISABLE_STAFF", "ENABLE_STAFF", "REVOKE_SESSIONS", "DELETE_STAFF"],
    sources: ["docs/implementation/spec-role-business-parity.md", "apps/web/src/pages/AccountsPage.tsx", "apps/web/src/pages/TokensPage.tsx", "packages/domain/src/command-permissions.ts", "待开发项/QinTopia-PMS-第9步-9.6-账号管理与误建会员删除-实施规格.md", "docs/operations/agent-command-protocol.md"],
    content: `账号密码及密钥管理仅网页登录，旧Token也不能管理密钥。设置→账号管理：管理员可建普通员工、重设密码、停用/启用、撤销会话；不能新增/管理其他管理员或自定角色权限。启停、撤销会话、删除在行内“更多”。员工凭当前密码改密。停用使会话/Token失效；启用不恢复旧凭证，重设密码不启用。仅此页新建未用空账号可删，其他保留历史。失效重登，权限不足找管理员，不共享账号。
设置→智能体与外部访问签发密钥（Token）、设范围/有效期、轮换/撤销；权限与轮换详情可展开，复制失败手动保存；不能因新增功能自动给旧Token增加能力。同角色网页和API共用业务规则。能在网页办不代表Token已获授权。外部岸岸按普通员工权限办理。服务号和整笔核销逐项授权；房型价格、会员产品、会员通知、误建会员删除和已有卡补转限管理员逐项授权。各外部智能体共用API，依Token身份/门店/命令权限办理；风险确认可通过对话，原指令覆盖必要事实不重复问，不代人同意。PREVIEW:*成功回执不代表业务完成；正式执行并回读一致才报完成，未知用原提交身份恢复。Token非登录密码；勿发Token/模型密钥给助手。内置助手通过可见菜单定位设置，不代改权限、不提交业务。`
  },
  {
    id: "assistant-help", title: "AI助手设置", commands: [],
    sources: ["docs/implementation/pms-copilot.md", "docs/implementation/pms-copilot-coverage.md", "apps/web/src/assistant/AssistantTrigger.tsx", "apps/web/src/assistant/assistant.css", "apps/web/src/assistant/Assistant.tsx", "apps/web/src/assistant/copilot.tsx", "apps/web/src/assistant/page-controls.ts", "apps/web/src/assistant/calendar.ts", "docs/operations/ai-assistant.md", "docs/operations/ai-question-records.md", "apps/api/src/assistant.ts", "apps/web/src/assistant/AssistantSettingsPage.tsx"],
    content: `侧栏/顶栏/表单点岸岸头像。宽屏右侧可上下拖动，聚焦按↑↓，拖选房态时暂隐。
粘贴/拖入/选图/拍照发单张原图给模型，JPEG/PNG/WebP≤8MB，含缩略图。管理员测试识图。
帮我操作按当前登录账号权限选房态日期、预填新建住宿/续住/换房，支持会员、工作台、经营概览和设置。重名请手选。按需进入核对，预览未生效。即时保存/声明/密码密钥/正式提交由本人完成。顶部点停止帮我操作或手改接管。中断看对话原因及入口限制，点缺项定位，补齐点“继续帮我”，员工核对提交。权限不足联系管理员。留存明细/退款流水/会员权益查页面。
归属门店管理员在设置→AI助手设主用/备用两张卡，测试后保存启用，改连接须重测，可能计费。全局启停立即生效，供应商勾选须保存；刷新先确认放弃草稿/测试结果，运行详情可展开。仅已启用的完整连接可用。“设为主用”互换，保留双方启用状态，无需重填Key，保留对话与上下文，当前回答继续，后续问题按新顺序。保存连接配置仍使旧对话失效。
首响等待60秒，连续60秒无有效进展才超时；文字、思考、工具增量均可续期，保活心跳不算，持续响应无总时限。停止即取消；停止、断线、退出或权限失效不触发备用。
短暂故障每问最多重试当前供应商一次，复用已完成查询；主仍失败时最多自动切备用一次，从原问题与历史上下文重答，清除失败草稿与暂存入口，不拼接主的中间回答。切备用后失败不循环；累计4次模型/6次工具预算不重置。普通界面仅思考/查询/回答，最终失败才报错，可用时提供“用备用重新回答”。鉴权/额度故障可直接备用；参数/内容过滤、安全、权限、保存配置、取消不重试。
主持续失败后10分钟内走备用；到期提问走备用并后台合成探测主，不发送业务资料、不让用户等待；完整测试通过后新问回主，失败再等10分钟，无人提问不探测。管理员可“立即检查恢复”，不改主备身份或中断在途回答。不能凭知识断言当前供应商、健康或余额，以设置页为准。“未解决”不训练模型，模型故障不影响PMS。`
  }
];

export function renderAssistantKnowledge(): string {
  return `员工操作知识（修订 ${assistantKnowledgeRevision}，功能基线 ${assistantKnowledgeBaseline}，不是生产部署状态证明）\n` +
    assistantKnowledgeTopics.map(topic => `${topic.title}\n${topic.content}`).join("\n");
}
