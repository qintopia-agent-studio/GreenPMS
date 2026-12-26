import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { accountManagementActions } from "../../../packages/contracts/src/account-management.ts";
import { humanGrantableCommandTypes } from "../../../packages/domain/src/command-permissions.ts";
import { assistantOrderActions } from "../../../packages/contracts/src/assistant.ts";
import { assistantKnowledgeTopics, renderAssistantKnowledge } from "../../../packages/contracts/src/assistant-knowledge.ts";
import { assistantTools } from "./assistant.ts";
import { buildAssistantSystemPrompt } from "./assistant-prompt.ts";

const context = { today: "2026-10-06", page: "订单", paymentAllocationEnabled: true };

describe("versioned employee operating knowledge", () => {
  it("covers every human-grantable business capability, including disabled capabilities with limitations", () => {
    const covered = new Set(assistantKnowledgeTopics.flatMap(topic => topic.commands));
    expect(humanGrantableCommandTypes.filter(command => !covered.has(command))).toEqual([]);
    expect([...covered].filter(command => !(humanGrantableCommandTypes as readonly string[]).includes(command))).toEqual([]);
    expect(new Set(assistantKnowledgeTopics.flatMap(topic => topic.accountActions ?? []))).toEqual(new Set(accountManagementActions));
    expect(new Set(assistantKnowledgeTopics.map(topic => topic.id)).size).toBe(assistantKnowledgeTopics.length);
    for (const topic of assistantKnowledgeTopics) {
      expect(topic.content.trim().length, topic.id).toBeGreaterThan(80);
      expect(topic.sources.length, topic.id).toBeGreaterThan(0);
      for (const source of topic.sources) {
        expect(existsSync(fileURLToPath(new URL(`../../../${source}`, import.meta.url))), `${topic.id}: ${source}`).toBe(true);
      }
    }
  });

  it("publishes reviewed business topics without web tools, internal sources or credential instructions", () => {
    const external = assistantKnowledgeTopics.filter(topic => topic.business);
    expect(assistantKnowledgeTopics.filter(topic => !topic.business).map(t => t.id))
      .toEqual(["accounts-tokens", "assistant-help"]);
    const rules = external.map(topic => topic.business!.rules).join("\n");
    expect(rules).not.toMatch(/docs\/|packages\/|apps\/|待开发项|助手最多返回|助手没有经营概览|主用.*备用|系统提示词|Bearer |qtp_demo|1[3-9]\d{9}/);
    expect(rules).toContain("只读账号不能写入");
    expect(rules).toContain("混合流水先确认拆分与归属");
    for (const topic of external) {
      expect(topic.business!.rules.trim(), topic.id).not.toBe("");
      for (const path of topic.sources) expect(rules).not.toContain(path);
    }
  });

  it("keeps the Copilot acceptance checklist in sync with every staff and account operation", () => {
    const matrix = readFileSync(new URL("../../../docs/implementation/pms-copilot-coverage.md", import.meta.url), "utf8");
    const rows = [...matrix.matchAll(/^\| `([A-Z_]+)` \|/gm)].map(match => match[1]);
    expect(rows.sort()).toEqual([...new Set([...humanGrantableCommandTypes, ...accountManagementActions])].sort());
  });

  // These are required evidence supplied to the model, not proof of a live model's answer quality.
  const scenarios = [
    { question: "企微客人昨天提前离店，今天到原退房日才发现仍在住，优惠和余款怎么办？", ids: ["stay-changes"], facts: ["调整退房日期", "已到或超过原退房日也可补办", "原人工优惠不自动沿用", "实际离店日和办理营业日", "登记客户留存"] },
    { question: "会员预订在哪里排房，权益不足扣款吗，如何查通知？", ids:["wechat-member-entitlements"], facts:["权益不足请联系服务号客服","待排房不占房","确认排房后建单并预留权益","设置→会员通知","交互记录","平台受理不能证明送达"] },
    { question: "只填短信签名，为什么岸岸提醒还缺模板？", ids: ["wechat-member-entitlements"], facts: ["设置→会员通知", "短信签名和模板ID须成对填写或均留空"] },
    { question: "老会员怎样绑定服务号，何时收到到期提醒？", ids: ["wechat-member-entitlements"], facts: ["预留手机号和短信验证码自助绑定", "换绑先解除原微信", "金额和住客资料不展示", "默认60天和30天", "一次性授权对应一条"] },
    { question: "员工能改20夜半年套餐吗，停售影响旧会员吗？", ids: ["membership-catalog"], facts: ["员工不可管理，管理员Token须单独授权", "20夜用了5+3剩12", "DRAFT也已锁定规格", "停售不影响老会员", "补录须选真实历史版本", "未查询不能猜商品或余额"] },
    { question: "会员款已经在企微退了部分，为什么还显示多收？匹配会再退钱或扣掉间夜吗？", ids: ["membership-sale"], facts: ["会员收款和退款登记权限", "匹配退款", "已成功且未占用", "净收扣除已匹配退款", "不再次退款、不改权益或升级规则", "升级转入款不可匹配"] },
    { question: "最后一夜已预订能续购吗？打折会减少间夜吗？", ids: ["membership-sale"], facts: ["用完且已退房", "仅预订冻结时不能续购生效", "调价不改变发放数量", "保留原合同和消费记录"] },
    { question: "2800元通用会员是标间30夜再加大床30夜吗，何时到期？", ids: ["membership-sale", "member-stay"], facts: ["2800元", "共享30间夜", "一年期限", "共用8间夜、余22", "不是各有30夜", "不自动转换旧会员"] },
    { question: "临时跨房型住宿已退房，余11间夜补一晚怎么填，能续住吗？", ids: ["member-stay"], facts: ["有更正权限的员工", "临时跨房型也可更正", "余11间夜补1晚填12", "保留原核销", "临时订单不能续住或再次换房"] },
    { question: "通用会员从标间换到大床要填临时安排吗，余额不足怎么办？", ids: ["member-stay"], facts: ["两房型正常入住与换房不需临时安排原因", "不重发权益或重算有效期", "覆盖不足时查看逐段覆盖和未覆盖部分报价", "其他房型仍按原规则核对"] },
    { question: "已退房一晚，退款匹配后原卡差这笔住宿费，能直接改余额吗？", ids: ["membership-conversion"], facts: ["管理员通过专项接口核对补转", "按原服务日核销一晚", "原卡期限不变", "不重复收款"] },
    { question: "单独办卡后差两晚住宿款，没退款，怎么补办？", ids: ["membership-conversion"], facts: ["限管理员，Token另授补转权", "无退款未调价", "会员订单差额处点“补办会员升级”", "选原住宿", "首晚起算的新期限", "逐晚核销", "不重复收款或开卡"] },
    { question: "升级缺手机号，我没有更正按钮，系统已通知管理员吗？", ids: ["membership-conversion"], facts: ["无权请管理员在本单补齐再升级", "勿称已通知"] },
    { question: "管理员补完主住客手机号就升级成功了吗？", ids: ["historical-corrections", "membership-conversion"], facts: ["订单“更正资料”补手机号", "有权补齐后继续核对", "按最终预览确认"] },
    { question: "未到或撤销入住没有流水，要点收款吗？", ids: ["refund-reconciliation"], facts: ["取消/未到/撤销入住勿指引直接收款", "有入口才在原单退款页一起补齐真实收退款"] },
    { question: "跨日升级从哪天算？缺资料、补差额或确认后没结果怎么办？", ids: ["membership-conversion"], facts: ["房态或订单详情", "缺手机号先更正", "缺档先建档", "住宿首晚起算", "核销全部服务日", "差额选真实企微新流水", "按办理营业日登记", "结果未知先查回执", "勿重复办理或收款"] },
    { question: "住过标间和大床，现在升级通用会员，需要确认前期临时安置吗？", ids: ["membership-conversion"], facts: ["全部属于所选在售产品的适用房型时按普通匹配升级", "无需确认临时安置", "按最终预览确认"] },
    { question: "订单已取消，收1000退1000都没登记，要先恢复订单吗？", ids: ["refund-reconciliation"], facts: ["一起补齐真实收退款", "收款和退款两项权限", "不恢复订单", "不改变住宿、计价或库存", "优先已有可退原款补退款", "另有漏记份额才补原款", "收1000退1000保留两笔"] },
    { question: "昨天漏记的退款今天还会提示吗，收退净额为0就对平了吗？", ids: ["refund-reconciliation"], facts: ["跨日期保留未处理项", "收款与退款分别逐笔对平", "净额相等不代表已对平", "同步延迟不能解释为无异常", "只读核对不自动登记或发起退款"] },
    { question: "到店还没办理、取消后仍占房和退款漏记各在哪里看，打开异常默认是什么？", ids: ["workbench-exceptions", "refund-reconciliation"], facts: ["工作台→异常", "“业务异常”（默认）", "“财务异常”", "逾期未办入住/退房", "结束后仍占房/会员天数", "订单与住宿状态不一致", "财务看订单款项及企微收退款漏记/金额不符"] },
    { question: "同一订单为什么在业务和财务都出现，两类数量加起来就是总订单数吗，夜审问题都覆盖了吗？", ids: ["workbench-exceptions"], facts: ["同单可出现在两类", "各列本类问题", "每类只计1笔", "角标计待办", "财务计订单和企微待办", "总数为两类相加", "非去重订单数", "尚无完整夜审"] },
    { question: "渠道全退后0元是不是资料缺失，会禁用其他订单吗？", ids: ["room-status", "refunds"], facts: ["完整退款与计价依据可核对", "不因合法全退禁用其他订单", "缺失或矛盾资料仍须核对", "部分退款、全额退款及撤销", "不等于允许普通企微新建或改价填0", "不证明平台实际到账"] },
    { question: "普通企微订单能调成0吗，免费和会员权益现金为0还合法吗？", ids: ["booking"], facts: ["普通非会员 WECOM 新建及更正金额必须大于0", "正式免费住宿、会员权益覆盖的合法零现金除外", "有会员档案不等于使用权益"] },
    { question: "岸岸看到释放申请和直接释放两个按钮，能替我确认吗？", ids: ["payment-allocation", "assistant-help"], facts: ["本人申请或确认只释放本笔", "申请编号关联登记、冲销回执", "资金尚未释放", "正式提交由本人完成"] },
    { question: "原收款已冲销但流水仍占用，管理员怎么核对？", ids: ["payment-allocation"], facts: ["本物业可写管理员", "须有收款和冲销权限", "可单人纠正本人历史误录", "核对已冲销的企微收款占用", "查看释放影响", "整笔核销回原单须核对全部旧登记及等额冲销", "申请编号关联登记、冲销回执", "资金尚未释放", "确认只释放本笔", "逐笔授权退回原流水", "回执记经办账号", "重试或冲销时已释放均返原回执", "回执及欠款", "勿重复收款"] },
    { question: "把已冲销的房费改配给另一张订单，要查什么？内置助手和只用 Token 的智能体各能办哪一步？", ids: ["payment-allocation", "accounts-tokens"], facts: ["本物业可写管理员须有收款和冲销权限", "管理员Token另授释放权", "流水号、金额、目标订单号可逐笔释放并匹配", "目标单“收款”选同一流水", "刷新核对欠款、可分配余额", "释放和收款回执", "不提交业务"] },
    { question: "两张订单合付款已整笔记在另一单，这单能调0消除欠款吗？", ids: ["payment-allocation"], facts: ["按真实合同金额及份额分配", "串单勿调零或改免费/权益", "历史归属及已退房零价错误交管理员核对", "助手不承诺已修复"] },
    { question: "已取消和已标记未到为什么不一定是异常，今天退房算逾期吗？", ids: ["workbench-exceptions"], facts: ["具体未完成事项", "正常取消/已标记未到不因状态或原住期纳入", "超过到店日仍预订", "超过离店日仍在住", "当天待离店不算逾期"] },
    { question: "取消后还收着600元，其中200留存，原住期过了还要处理吗？", ids: ["workbench-exceptions", "retained-refund-release"], facts: ["应收不足为欠款", "已登记有效剩余留存除外", "剩余留存200元，应退400元", "已用/已退/已解除不再抵扣", "不代表退钱给客户", "资金和资料异常跨日期持续", "负净额或留存超额待核对"] },
    { question: "渠道没普通收款就是欠款吗，全额退款登记能证明平台到账吗？", ids: ["workbench-exceptions"], facts: ["普通收款为0不等于欠款", "全退净额0不报退款异常", "资料缺失待核对", "不证明平台实际到账", "会员抵扣不当现金欠款"] },
    { question: "你能查全店异常吗，第一页2条是不是只有2笔？", ids: ["workbench-exceptions"], facts: ["每类只计1笔", "原因金额不相加", "页面/API同源", "需门店READ", "总数非本页条数", "失败/未加载不算零", "助手无实时异常查询", "外部另验"] },
    { question: "会员列表怎么排序，剩余权益和到期日怎么看？", ids: ["member-profile"], facts: ["最近加入本店", "右侧默认展开首位会员详情", "每份会员权益", "不混加不同权益", "已扣除冻结占用", "保留搜索、分页和浏览位置"] },
    { question: "F栋宿舍象征性收费还计入经营入住率吗？", ids: ["dashboard", "catalog"], facts: ["经营单元", "非经营单元", "分类下拉框选择后直接保存", "不用填写理由", "不提供整栋批量设置", "跨房住宿按实际房间和日期分段", "房态、订单与财务事实仍保留", "现有经营销售额不随住宿统计开关删减"] },
    { question: "房态慢、翻上个月一直刷新怎么办？", ids: ["room-status"], facts: ["后台约15秒", "不会无限自动重试", "可以返回今天", "办理仍需服务端重新核对", "结果未知应查询原回执"] },
    { question: "从工作台回房态会自动打开上次订单吗，房态变了要手动刷新吗？", ids: ["room-status"], facts: ["保留浏览位置", "不自动打开订单详情", "完整订单页点击“返回房态”", "自动读取最新数据", "不显示选区变化提示", "无需点击“刷新房态”", "安全校验保留", "实际操作受阻才提示具体原因及下一步"] },
    { question: "房态日历怎样左右看日期，要先滚到房间列表底部吗？", ids: ["room-status"], facts: ["屏幕最底端的横向滚动条", "无需先滚到房间列表底部", "上下浏览房源仍使用整页滚动"] },
    { question: "企微补录本单387.5能填吗，实收能选为什么本单不行？", ids: ["booking", "pricing"], facts: ["包括企微直订及住宿补录", "387.50元", "本单金额与实际收款是两个字段", "不要取整或改渠道绕过", "政策基础价仍按原规则计算"] },
    { question: "企微已收到1000元，只匹配300元，算哪天多少收入？", ids: ["operating-sales"], facts: ["本次实际匹配份额", "匹配完成的PMS日期", "只收到钱不计住宿销售额", "不能重复认定历史已计收入"] },
    { question: "售卡收款后用会员入住，原住宿款转会员还会再算吗？", ids: ["operating-sales"], facts: ["会员真实收款成功登记到会员订单时", "不等待入住核销或权益生效", "权益入住和住宿收款转会员不再加一次", "只新增真实补款"] },
    { question: "渠道订单取消为0元了，平台退款在哪登记？", ids: ["refunds"], facts: ["原订单的退款入口", "本次应结减少金额", "即使订单取消后合同为0", "仍可登记退款", "不发起平台退款", "已封账月份不能重复补登记"] },
    { question: "游牧岛应结277.20元能录角分吗，已退房录错了怎么办？", ids: ["booking", "pricing"], facts: ["277.20", "最多两位小数", "已退房", "保留原值", "不改变退房与库存", "不等于办理收款或退款"] },
    { question: "逐日人数和统计依据在哪里，需要点开吗？", ids: ["dashboard"], facts: ["逐日人数与统计依据", "始终展开显示", "长表保留滚动查看", "免费分类的展开/收起切换仍保留"] },
    { question: "待到店和待离店在哪里看，是几个人还是几笔订单，能看到住客和房间吗？", ids: ["dashboard"], facts: ["今天的接待安排", "该区域下方就地展开", "再次点击同项可收起", "点击另一项切换名单", "昵称姓名及主住客/同行人", "房间或床位及楼栋", "订单入住与离店日期", "查看订单", "数量按订单计数，不是人数", "今天计划入住且尚未入住", "计划今天离店且仍在住", "经营住宿范围和门店READ权限", "不随历史日期变化", "不展示证件号，不推断联系方式", "展开名单不办理入住或退房"] },
    { question: "当前在住和所选期间全部是什么意思，怎么返回？", ids: ["dashboard"], facts: ["当前在住", "所选期间全部", "按人", "按人次", "不随顶部历史日期变化", "所选期间实际住过的全部连续住宿", "仍在住或已离店", "完整夜数", "同一人离店后再来分别计次", "返回居住概览"] },
    { question: "所选日期不包含今天怎么办，后来才离店的是否纳入？", ids: ["dashboard"], facts: ["统计截止日取所选结束日与今天中较早的一天", "不把截止日之后的实际住宿倒灌历史", "期间首日已离店的不纳入", "截止日当天入住计0晚", "纯未来区间没有已发生住宿", "不含仅预订未入住", "历史期间全部不一定包含今天才入住的人"] },
    { question: "回头客能用昵称匹配吗，卡片里的2条是2个人吗？", ids: ["dashboard"], facts: ["昵称优先、姓名辅助做模糊匹配", "无需补证件或逐条人工核对", "不是去重后的回头客人数", "同一人回来两次计两条", "人数见详情", "再次入住日期落在所选期间才纳入", "仅预订未入住不算回访"] },
    { question: "不填证件号就不统计时长、还要员工逐条核对吗？", ids: ["dashboard"], facts: ["已有住客登记ID和完整有效住宿时间线自动计算", "不要求补录证件号", "不增加逐条人工核对步骤", "原单续住和换房", "昵称优先、姓名辅助做模糊匹配", "昵称姓名近似统计"] },
    { question: "住宿时长怎么分档，40晚属于哪一档，两种口径是否一致？", ids: ["dashboard"], facts: ["两者统一为六档", "不足1周（≤6晚）", "1–2周（7–13晚）", "2–3周（14–20晚）", "3周至1个月（21–30晚）", "1–2个月（31–60晚）", "超过2个月（≥61晚）", "月按固定30晚划分", "不改变实际夜数", "不计未来预订夜"] },
    { question: "当前欠款和留存在哪里，历史日期会改变它们吗，资金页签排在哪里？", ids: ["dashboard"], facts: ["当前现场", "住宿欠款", "客户留存待用", "均不随历史日期变化", "不在历史概览重复显示", "资金与欠款（默认）、未来已订、楼栋与房型", "查看免费占用明细"] },
    { question: "今日新增订单和住宿欠款点开在哪里，能看住客、房间和金额吗？", ids: ["dashboard"], facts: ["三卡正下方共用通栏面板就地展开", "同项收起、异项切换，不跳页底", "住客昵称姓名、房间或床位、住期、订单创建时间和当前状态", "该订单欠款金额", "新增与欠款明细可点“查看订单”", "缺项明确提示待核对", "仍按创建日计新增订单", "欠款与留存仍按原公式展示当前余额，读取权限不变"] },
    { question: "客户留存待用明细上的来源订单住客就是钱的主人吗，余额能在这里直接用掉吗？", ids: ["dashboard", "retained-use"], facts: ["资金归属客户、当前可用余额及来源订单对应住客与房间", "以记录的资金归属为准", "来源订单住客不能自动认定为资金归属客户", "留存明细可点“查看来源订单”", "展开明细不办理收款、退款或使用留存", "不能凭同名自动扣款"] },
    { question: "共居看板怎么查看续住和天数，分类有冲突是不是总人数也未知？", ids: ["dashboard"], facts: ["共居经营看板", "当前在住", "所选期间全部", "“返回居住概览”按钮", "分类冲突不抹掉已知总人数", "撤销登记不等于真实离店", "只排除该天未知住宿量", "记录计数不等同去重人数", "不把提前晚数当损失收入"] },
    { question: "在哪里看经营，收款是不是收入，能直接告诉我实时入住率吗？", ids: ["dashboard"], facts: ["/dashboard", "门店READ权限", "最多366天", "不筛门店资金", "按PMS登记时间", "非银行到账", "旧错误会员收款冲销计更正", "没有经营概览实时统计查询工具", "未知来源进入待核对", "不含离店日"] },
    { question: "客人付1000元，怎么分到两张或更多预订？", ids: ["payment-allocation"], facts: ["同流水A单400、B单600元", "多单同理", "逐单预览确认", "会员收款整笔独占"] },
    { question: "取消B以后是不是自动退款并能把600给C？", ids: ["cancel-no-show", "refunds"], facts: ["不会自动退款", "不会自动释放", "现金净额400元", "不能再拿600元"] },
    { question: "取消的600留到下次怎么操作？", ids: ["retained-create"], facts: ["来源订单", "登记客户留存", "联系方式/核验依据", "不是充值钱包", "不会自动转成公共余额"] },
    { question: "客户让我用留存给朋友付400，还剩多少？", ids: ["retained-use"], facts: ["目标住宿订单", "授权", "剩余200元", "不新增现金收入", "不能直接查询留存清单或实时余额"] },
    { question: "剩下200退款，误标留存如何解除？", ids: ["retained-refund-release"], facts: ["来源订单", "已成功", "不发起实际退款", "不成为公共可分配余额", "已使用部分不能直接抹掉"] },
    { question: "客人先改期又换房，退房日在哪间房看待退，点开是哪一单？", ids: ["room-status"], facts: ["最后一晚实际入住的房间或床位", "点“待退”看应退订单", "点住宿条看对应订单"] },
    { question: "今天能预订为什么不能入住？", ids: ["room-status"], facts: ["不含离店日", "不代表后客现在可以入住", "先让前客正式办理退房", "不是系统预订上限"] },
    { question: "客人付了300元，本单只记了50元，冲销后可以重新分配多少？", ids: ["reverse-facts"], facts: ["只撤销本单所选登记的匹配", "以确认页金额为准", "例如本单占88元", "现金或没有匹配的登记只更正本单", "原收款可用额不增加", "不能直接撤销", "历史补办"] },
    { question: "怎么把这笔拆分资金升级成会员？", ids: ["membership-conversion"], facts: ["拆分收款或内部划转来源禁止转会员", "不是再次收款"] },
    { question: "撤销入住会恢复预订吗？", ids: ["revoke-fulfillment"], facts: ["未被实际使用", "不是恢复为原预订", "管理员受控纠错"] },
    { question: "跨房型升级会员后还能换房续住吗？", ids: ["membership-conversion"], facts: ["保留实际房间", "不是要求先换房", "连续的整房时间线", "发生过房型变更", "前期临时安置", "目标会员房型至少出现一段", "不能自动套用普通会员续住说明", "跨房型升级后延长、换房和历史房间安排纠错被阻止"] },
    { question: "两晚的维修锁怎么释放？", ids: ["maintenance"], facts: ["维修/锁房", "异常", "当日任务", "核对整笔再确认释放"] },
    { question: "清洁按钮怎么用？", ids: ["maintenance"], facts: ["清洁工作流关闭", "内部占用也不是当前可办理能力"] },
    { question: "如何改房型价格、工作人员权限和外部密钥？", ids: ["catalog", "accounts-tokens"], facts: ["设置→房型与价格", "设置→账号管理", "设置→智能体与外部访问", "不能因新增功能自动给旧Token增加能力"] }
  ];
  scenarios.push({ question: "换一个外部智能体也能办理吗，风险确认要回PMS页面吗？", ids: ["accounts-tokens"], facts: ["账号密码及密钥管理仅网页登录", "各外部智能体共用API", "依Token身份/门店/命令权限办理", "风险确认可通过对话", "原指令覆盖必要事实不重复问", "不代人同意", "通过可见菜单定位设置，不代改权限、不提交业务"] });
  scenarios.push({ question: "外部智能体拿到退房预览成功回执，就能说退房完成了吗？", ids: ["accounts-tokens"], facts: ["PREVIEW:*成功回执不代表业务完成", "正式执行并回读一致才报完成", "未知用原提交身份恢复"] });
  scenarios.push({ question: "续住已经成功，却提示结果需要恢复查询，还不能新建住宿，能清空缓存重做吗？", ids: ["workspace"], facts: ["新操作可能暂时暂停", "点击查询原操作结果", "订单已经生效时不要重新办理", "请管理员排查", "不要清空浏览器记录来绕过"] });
  scenarios.push({ question: "可以帮我建预订或打开房型设置吗？", ids: ["assistant-help"], facts: ["当前登录账号权限", "新建住宿", "经营概览和设置", "正式提交由本人完成"] });
  scenarios.push({ question: "订单列表怎么切换搜索留存客户？", ids: ["retained-use"], facts: ["资金视图", "客户留存待用", "包含已处理历史"] });
  scenarios.push({ question: "有多单同名，我能让助手猜一个吗？", ids: ["assistant-help"], facts: ["重名请手选"] });
  scenarios.push({ question: "可以选多晚房态、生成维修核对并自动提交吗？", ids: ["assistant-help"], facts: ["选房态日期", "按需进入核对", "预览未生效", "正式提交由本人完成"] });
  scenarios.push({ question: "岸岸挡住房态格怎么办？", ids: ["assistant-help"], facts: ["宽屏右侧可上下拖动", "聚焦按↑↓", "拖选房态时暂隐"] });
  scenarios.push({ question: "岸岸帮我预订时停下了，怎么找缺项并继续？", ids: ["assistant-help"], facts: ["点岸岸头像", "按当前登录账号权限", "中断看对话原因", "点缺项定位", "补齐点“继续帮我”", "员工核对提交"] });
  scenarios.push({ question: "点名的入口灰了，岸岸会怎么解释？", ids: ["assistant-help"], facts: ["中断看对话原因", "入口限制", "权限不足联系管理员"] });
  scenarios.push({ question: "员工改会员产品或去服务号设置时权限不够，岸岸可以代办吗？", ids: ["assistant-help"], facts: ["按当前登录账号权限", "权限不足联系管理员"] });
  scenarios.push({ question: "截图能帮我续住吗，怎么中途停？", ids: ["assistant-help"], facts: ["单张原图", "测试识图", "缩略图", "帮我操作", "停止帮我操作", "继续帮我", "员工核对提交"] });
  scenarios.push({ question: "模型还在慢慢回答，超过一分钟会被停止吗？", ids: ["assistant-help"], facts: ["首响等待60秒", "连续60秒无有效进展才超时", "文字、思考、工具增量均可续期", "保活心跳不算", "持续响应无总时限", "停止即取消", "权限失效不触发备用"] });
  scenarios.push({ question: "把备用设为主用会停用旧主、让我重新对话吗？", ids: ["assistant-help"], facts: ["仅已启用的完整连接", "保留双方启用状态", "保留对话与上下文", "当前回答继续", "后续问题按新顺序", "保存连接配置仍使旧对话失效"] });
  scenarios.push({ question: "备用供应商怎么设置，主恢复后什么时候切回？", ids: ["assistant-help"], facts: ["主用/备用两张卡", "改连接须重测", "设为主用", "无需重填Key", "使旧对话失效", "最多自动切备用一次", "用备用重新回答", "10分钟", "无人提问不探测", "不发送业务资料", "不让用户等待", "立即检查恢复", "不改主备身份", "不能凭知识断言当前供应商"] });
  scenarios.push({ question: "已经查到订单或显示半截回答后失败，还要手动切备用吗？", ids: ["assistant-help"], facts: ["每问最多重试当前供应商一次", "复用已完成查询", "最多自动切备用一次", "从原问题与历史上下文重答", "清除失败草稿与暂存入口", "不拼接主的中间回答", "切备用后失败不循环", "累计4次模型/6次工具预算不重置", "普通界面仅思考/查询/回答", "最终失败才报错"] });
  scenarios.push({ question: "权限失效或供应商额度不足时也会反复调用吗？", ids: ["assistant-help"], facts: ["鉴权/额度故障可直接备用", "参数/内容过滤、安全、权限、保存配置、取消不重试", "停止、断线、退出或权限失效不触发备用"] });
  scenarios.push({ question: "AI 设置勾选就生效吗，刷新会丢掉修改吗？", ids: ["assistant-help"], facts: ["全局启停立即生效", "供应商勾选须保存", "刷新先确认放弃草稿/测试结果"] });
  scenarios.push({ question: "员工的停用入口在哪里，访问密钥复制失败怎么办？", ids: ["accounts-tokens"], facts: ["行内“更多”", "复制失败手动保存", "权限与轮换详情可展开"] });
  scenarios.push(
    { question: "登记退款时订单刷新失败，要关闭重填吗？", ids: ["refunds"],
      facts: ["临时读取失败，保留草稿", "等恢复再核对", "勿重复登记"] },
    { question: "同事更正了住宿人，我刚才填的内容还能提交吗？", ids: ["historical-corrections"],
      facts: ["旧草稿不能提交", "重新打开表单核对最新资料"] },
    { question: "网页能办理，为什么岸岸还提示缺权限？它可以自己开通吗？", ids: ["accounts-tokens"],
      facts: ["同角色网页和API共用业务规则", "能在网页办不代表Token已获授权", "岸岸按普通员工权限办理", "旧Token也不能管理密钥", "设置→智能体与外部访问"] },
    { question: "普通员工能核销整笔流水吗？用 API 办还要什么权限？", ids: ["payment-allocation"],
      facts: ["整笔核销需收款权", "Token另授核销权", "管理员可办理或指派", "普通员工仅限被指派的独立复核人"] },
    { question: "服务号预订、绑定和配置通知都能交给普通员工吗？", ids: ["wechat-member-entitlements", "accounts-tokens"],
      facts: ["预订另需建单权", "绑定另需建会员权", "管理员在设置→会员通知", "会员通知、误建会员删除和已有卡补转限管理员逐项授权"] }
  );
  it.each(scenarios)("supplies required evidence for: $question", ({ ids, facts }) => {
    const evidence = assistantKnowledgeTopics.filter(topic => ids.includes(topic.id)).map(topic => topic.content).join("\n");
    const prompt = buildAssistantSystemPrompt(context);
    for (const fact of facts) { expect(evidence).toContain(fact); expect(prompt).toContain(fact); }
  });

  it("includes the complete knowledge, not a keyword subset, for initial and unrelated-page questions", () => {
    for (const page of ["房态", "会员", "未知页面"]) {
      const prompt = buildAssistantSystemPrompt({ ...context, page });
      expect(prompt).toContain(renderAssistantKnowledge());
      expect(prompt).toContain("不是生产部署状态证明");
      expect(prompt).toContain("未覆盖规则说明不确定");
      expect(prompt).toContain("settings仅为AI助手设置");
      for (const action of assistantOrderActions) expect(prompt).toContain(action);
    }
  });

  it("uses the actual write feature flag without mistaking it for permission or deleting historical guidance", () => {
    const disabled = buildAssistantSystemPrompt({ ...context, paymentAllocationEnabled: false });
    expect(disabled).toContain("未开启；不能指导当前用户执行拆分分配或留存写入");
    expect(disabled).toContain("历史记录按页面查询");
    expect(disabled).toContain("包含已处理历史");
    expect(disabled).not.toContain("本实例收款分配与客户留存写入开关：已开启");
    expect(buildAssistantSystemPrompt(context)).toContain("已开启，但仍需核对当前门店流水来源、权限、订单资格");
  });

  it("keeps live data separate from operating instructions and does not add write or private-data tools", () => {
    const prompt = buildAssistantSystemPrompt({ ...context, orderId: "synthetic-order" });
    expect(prompt).toContain('"orderId":"synthetic-order"');
    expect(prompt).toContain("示例只解释流程，不是实际交易数据");
    expect(prompt).toContain("不能提交业务或调用不存在的工具");
    expect(assistantTools.map(tool => tool.function.name)).toEqual(["search_orders", "search_members", "availability", "order_details", "open_entry"]);
    // Explicit budget: force review before silent prompt growth or accidental source-code inclusion.
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThan(45_000);
    expect(prompt.length).toBeLessThan(18_000);
    expect(prompt).not.toContain("docs/implementation/");
    for (const paymentAllocationEnabled of [true, false]) {
      const orderPrompt = buildAssistantSystemPrompt({ ...context, orderId: "00000000-0000-4000-8000-000000000001", paymentAllocationEnabled });
      expect(Buffer.byteLength(orderPrompt, "utf8")).toBeLessThan(45_000);
    }
  });
});


it("当前人数与今日经营指标提供正确的范围和金额口径", () => {
 const topic=assistantKnowledgeTopics.find(topic=>topic.id==="dashboard")!;
 for(const text of ["今日入住", "今日新增订单", "今日登记金额", "含补录", "退款和更正", "不冒充实际现金到账", "组成明细"]) expect(topic.content).toContain(text);
});

it("explains cancellation of an empty duplicate membership without deleting the active membership", () => {
  const topic = assistantKnowledgeTopics.find(topic => topic.id === "membership-sale")!;
  expect(topic.commands).toContain("CANCEL_MEMBERSHIP_ORDER");
  for (const rule of ["从未有任何收款记录", "收款已冲销为零也不属于空白订单", "不影响其他正常订单及核销", "不能用删除会员"]) expect(topic.content).toContain(rule);
  expect(buildAssistantSystemPrompt(context)).toContain("取消订单");
});


it("当前现场解释已确认人数、待认领与真实零值的区别", () => {
 const content=assistantKnowledgeTopics.find(topic=>topic.id==="dashboard")!.content;
 for(const text of ["退房日期当天不计入", "每笔订单每日最多计1人", "不能继承旧长住资格", "查看在住名单", "今日暂无已确认业务", "今日暂无金额登记", "尚未认领的余额", "首次同步时间", "未认领和待核对金额不计入已确认合计"]) expect(content).toContain(text);
});


it("社区人数按退房日排除并按权益使用统计会员，不要求本人核验", () => {
 const content=assistantKnowledgeTopics.find(topic=>topic.id==="dashboard")!.content;
 for(const text of ["退房日期当天不计入", "不要求确认住客是会员本人", "每笔订单每日最多计1人", "不要求为看板补证件", "会员ID只表示权益来源", "已核销权益扣除返还", "不能继承旧长住资格"]) expect(content).toContain(text);
 for(const text of ["本人在住转会员", "证件身份一致", "点击“查看记录”"]) expect(content).not.toContain(text);
 expect(buildAssistantSystemPrompt(context)).toContain("查看在住名单");
});

it("居民不包含免费住宿", () => {
 const content=assistantKnowledgeTopics.find(topic=>topic.id==="dashboard")!.content;
 for(const text of ["有效付费住宿区间", "免费住宿不计入居民", "使用付费会员权益"]) expect(content).toContain(text);
});
