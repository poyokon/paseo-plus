import type { Proposal, Rule } from "../../shared/design-inbox";
import { mask } from "../insights/privacy";
import type { Candidate } from "./store";

type Finding = {
  matches: RegExp; subject: RegExp; component: string; category: Rule["category"];
  title: string; problem: string; advice: string; check: string;
};
const findings: Finding[] = [
  {
    subject: /草稿/, matches: /消失|不见|丢失|被隐藏|被过滤|跳位|闪回|不显示|隐藏了/,
    component: "sidebar", category: "state", title: "打开已有草稿时保留原位置",
    problem: "选中草稿后从列表移除该行，导致相邻话题跳位。",
    advice: "在原分组保留有内容的草稿，打开时只更新选中态。",
    check: "打开已有草稿，核对草稿仍选中且下一行位置不变。",
  },
  {
    subject: /侧栏|侧边栏|草稿|话题|列表|条目/, matches: /错位|不齐|没对齐|未对齐|漂浮|居中漂移|不对齐|偏移|缩进不一|左右跳/,
    component: "list", category: "layout", title: "对齐同组条目的图标与文字",
    problem: "同组条目的文字起点不一致，切换时出现横向跳动。",
    advice: "共享图标槽宽度和左内边距，标题沿同一条竖线排列。",
    check: "分别选中相邻条目，比较图标和首字的左边缘。",
  },
  {
    subject: /卡片|面板|列表/, matches: /边框.{0,6}(?:太多|重复|过重|嵌套)|重复.{0,6}边框|多层边框/,
    component: "card", category: "hierarchy", title: "去掉嵌套内容的重复边框",
    problem: "内外层同时绘制边框，让同组内容看起来彼此割裂。",
    advice: "保留外层轮廓，内部改用行距和小标题区分分组。",
    check: "沿卡片边缘向内查看，确认同一区域只绘制一层轮廓。",
  },
  {
    subject: /列表|侧栏|分组|标题|名称|卡片/, matches: /重复显示|冗余|重复出现|重复.*(?:名称|标题|边框)|(?:标题|名称).*重复/,
    component: "list", category: "hierarchy", title: "去掉分组内重复的识别信息",
    problem: "每行重复分组信息，挤占区分内容的空间。",
    advice: "分组标题只显示一次，子项优先呈现状态和首行摘要。",
    check: "展开两条同组记录，核对标题只出现一次且摘要可以区分。",
  },
  {
    subject: /焦点|键盘|focus/i, matches: /丢失|消失|未恢复|没有回|不回|未返回|跳到|失焦|lost/i,
    component: "dialog", category: "a11y", title: "关闭浮层后恢复键盘焦点",
    problem: "关闭浮层后焦点丢失，键盘浏览被迫从头开始。",
    advice: "打开时记录触发控件，关闭时将焦点还给该控件或其相邻可用项。",
    check: "只用键盘打开再关闭浮层，核对下一次 Tab 的目标。",
  },
  {
    subject: /删除|清空|移除|抛弃|破坏性/, matches: /紧邻|太近|挨着|紧贴|相邻|并排|误触|误点|无确认|没有确认/,
    component: "button", category: "interaction", title: "分开破坏性操作与日常操作",
    problem: "删除入口靠近常用操作，容易误触。",
    advice: "把删除入口移至独立区域，确认时写明对象并提供取消。",
    check: "核对删除与保存分区，取消删除后原内容保持不变。",
  },
  {
    subject: /热区|点击区域|触控|按钮|点击范围/, matches: /太小|过小|太窄|难点|误触|点不到|难以点击/,
    component: "button", category: "a11y", title: "扩大按钮可点击区域",
    problem: "按钮触控区域过小或相邻热区过近，容易误触。",
    advice: "常规按钮保留至少 44px 的点击高度，紧凑按钮至少 36px，相邻热区不重叠。",
    check: "测量可点击边界，逐个点击相邻按钮的边缘核对响应。",
  },
  {
    subject: /文字|标签|正文|颜色|配色|对比度|暗色|深色|浅色|contrast|text/i,
    matches: /看不清|难以辨认|不清晰|过浅|太浅|太暗|低对比度|对比度.{0,6}(?:低|不足|差|不够|不达标)|low contrast/i,
    component: "label", category: "color", title: "保证文字在所在表面清晰可读",
    problem: "文字与实际背景对比度不足，辅助信息难以辨认。",
    advice: "按所在表面选择前景色，普通文字与背景的对比度至少为 4.5:1。",
    check: "测量深浅主题下默认态和选中态的文字对比度。",
  },
  {
    subject: /底栏|底部导航|底部操作|底部工具栏|\btab[- ]?bar\b/i, matches: /挡住|遮挡|盖住|覆盖|重叠|遮住/,
    component: "navigation", category: "layout", title: "为底栏保留独立布局空间",
    problem: "底栏覆盖滚动内容，最后一项无法完整显示。",
    advice: "将底栏排在滚动区之外，内容区按剩余高度收缩。",
    check: "滚动至末尾，确认最后一项完全位于底栏上方且可以点击。",
  },
  {
    subject: /按钮|操作区|工具栏|导航|button|toolbar/i, matches: /挤出|溢出|重叠|裁切|截断|遮挡|被挡|遮住|挤压|超出|overlap|overflow|clipp?ed/i,
    component: "toolbar", category: "layout", title: "窄屏保留可见的操作入口",
    problem: "操作行宽度不足时按钮被裁切或相互重叠。",
    advice: "为主操作保留完整宽度，空间不足时将次要操作换到下一行。",
    check: "在 320px 容器核对所有按钮边界，逐项确认可见且不相交。",
  },
  {
    subject: /文本|文字|标题|列表|侧栏|弹窗|卡片|表格|页面|内容|横向滚动条|text|title|dialog/i,
    matches: /挤出|溢出|重叠|裁切|裁剪|截断|遮挡|遮住|被挡|撑破|撑宽|超出|出现横向滚动|overflow|overlap|clipped/i,
    component: "panel", category: "layout", title: "长内容在容器内换行",
    problem: "内容宽度超过可用空间，导致文字溢出或被裁切。",
    advice: "允许内容列收缩，长正文在容器边缘换行，摘要截断时可展开全文。",
    check: "在窄容器放入连续长文本，核对无横向滚动且可读到末尾。",
  },
];

const workflow = /指令|工单|流程|权限|授权|审批|验收记录|验证记录|补齐|禁止变更|不得修改|复核|评审|派工|工厂任务|任务编号|验收项|开发记录|构建|执行命令|禁止修改|仅允许|不得变更|交付|工期|里程碑|部署|推送|提交代码|命令|脚本|工作树|分支|仓库|回执|凭据|密钥|终端|执行器|\b(?:npm|pnpm|yarn|git|sudo|curl|bash|ssh|node|pytest|vitest|docker|make|token|password|preview|staging|factory|worktree|runner|executionId|runId|agentId|workspaceId|M\d+)\b/i;
const engineering = /(?:单元|集成|自动化|回归|端到端|冒烟|执行|运行|重跑|补充|补齐|通过|跑完|新增|编写|修复|添加|完善)测试|测试(?:用例|套件|脚本|命令|覆盖|报告|记录|日志|结果|失败|通过|未通过|环境|代码)|\b(?:test|check|build)\s+--/i;
const internal = /\b(?:task|run|agent|exec(?:ution)?|repo|project|workspace|worktree|session|job|trace|ticket|internal|runner|factory|reviewer|builder)(?:[-_]?id\b|[-_][\w-]+)|\b[\da-f]{8}-[\da-f]{4}-|[a-f0-9]{10}|\d{7}|\b\w+[-_]\w*\d{4,}\b/iu;
const fileReference = /\\|(?:^|[\s:~.("'=])\/\S|\/{2}|[\w.-]+\/[\w.-]+\/|\b(?:src|client|server|shared|test|tools|docs|users|home|private|tmp|var|opt|etc|volumes|workspace|packages|apps)\/|\/[\w.-]+\.[a-z0-9]+\b|[\w-]+\.(?:tsx?|jsx?|jsonl?|sh|md|css|vue|py|yml|yaml|log)\b/i;
const maintenance = /旧污染|污染记录|旧提案|(?:收件箱|待审).{0,24}(?:仍显示|误收|误入|混入|泄漏|泄露)|(?:提案|收件箱|待审|历史记录|旧稿).{0,36}(?:清理|屏蔽|过滤|隔离|删除|隐藏|泄露|泄漏|污染)|(?:清理|过滤|隐藏|删掉|屏蔽|移除|剔除).{0,36}(?:提案|收件箱|待审|历史|记录|候选|旧稿)/;
const inboxContext = /提案|收件箱|待审|已采纳记录|旧稿|污染|候选规则|历史清理|过滤掉/;
function unsafe(text: string) {
  const value = text.normalize("NFKC").replace(/`((?:aria-[a-z-]+|min-width|tab-bar))`/gi, "$1");
  return workflow.test(value) || engineering.test(value) || maintenance.test(value) || fileReference.test(value) ||
    internal.test(value) || /[`$@#{}|]|\p{Cf}/u.test(value) || mask(value) !== value;
}

const verification = /核对|检查|确保|验证(?!记录)|验收(?:标准|要求|条件)|(?:请|需要|已)确认|(?<!无|没有|待|二次)确认(?!按钮|键|框|弹窗|对话框|控件|操作)/;
const negatedPrefix = /无(?!障碍|法|效)|没有|(?:不|未|没)(?:再|会|曾|应)*(?:被|受|出现|发生|存在|产生|看到)|(?:不|未|没)(?:再|会|曾|应|相互|互相|明显)*$/;

function observed(finding: Finding, clause: string) {
  if (!finding.subject.test(clause)) return false;
  const issue = finding.matches.exec(clause);
  if (!issue || negatedPrefix.test(clause.slice(0, issue.index).trimEnd())) return false;
  return !/(?:不|未|没有|无)(?:再|会|明显|出现)?(?:重复|过重|嵌套|太多|低|差)/.test(issue[0]);
}

function evidenceClauses(line: string) {
  const sentences = line.normalize("NFKC").replace(/```[\s\S]*?(?:```|$)/g, "")
    .split(/[。！？!?;\n]|(?<=\.)\s+/);
  return sentences.flatMap(sentence => {
    if (inboxContext.test(sentence) || maintenance.test(sentence)) return [];
    return sentence.split(/但是?|然而|不过|可是|却/).flatMap(segment => {
      let checking = false;
      return segment.split(",").flatMap(part => {
        const clause = part.trim().replace(/^(?:[\w.-]+\/)*[\w.-]+\.(?:tsx?|jsx?|css|vue)(?::\d+){0,2}:?\s+/i, "");
        if (verification.test(clause)) checking = true;
        else if (/^(?:实际发现|实测发现|观察到|仍然存在)/.test(clause)) checking = false;
        return checking ? [] : [clause];
      });
    });
  });
}

export function learn(source: "request" | "review", feedback: string[]): Candidate[] {
  const result = new Map<string, Candidate>();
  for (const line of feedback) {
    if (line.length > 32000) continue;
    for (const clause of evidenceClauses(line)) {
      if (source === "request" && /^(?:需要|要求|目标|本轮|完成|补充|继续|禁止|仅|不得|不要|先|再|把|将|隐藏)/.test(clause)) continue;
      if (/^(?:请|务必|必须|执行|测试|清理|删掉|过滤|剔除)/.test(clause)) continue;
      if (clause.length > 200 || unsafe(clause) ||
          /未发现|未见|不存在|不再|已(?:经)?(?:解决|修复|消除)|避免|防止|不得|禁止|不应|不能|是否|回归|排查|运行|修复.{0,16}(?:问题|缺陷)|解决了|已通过|通过了|保留证据|补充证据|无需|如果|可能|示例|never|without|fixed|no overflow/i.test(clause)) continue;
      const finding = findings.find(f => observed(f, clause));
      if (!finding) continue;
      const { title, category, component, problem, advice, check } = finding;
      const key = "factory:" + title;
      if (!result.has(key)) result.set(key, {
        key, source: { kind: "factory-rework", runId: "factory" },
        diffSummary: problem + advice,
        draft: { title, category, severity: /P0|阻断/.test(clause) ? "P0" : "P1", platforms: ["plugin"],
          components: [component], dont: problem, do: advice, enforcement: "gate3_visual", graduation_hint: check },
      });
    }
  }
  return [...result.values()];
}

const visualSubject = /界面|控件|颜色|对比度|热区|按钮|边框|间距|表单|菜单|字号|字重|浮层|搜索|导航|列表|话题|草稿|标题|操作|卡片|侧栏|边栏|工具栏|输入框|标签|头像|图标|面板|焦点|滚动|弹窗|弹层|页[面签]|行高|正文|文字|文本|布局|路径|分组|对齐|选中态|触控|键盘|视口|暗色|主题|样式|组件|无障碍|留白|像素|缩放|\b(?:aria-label|min-width|tab-bar)\b/i;
const concrete = /缩短|缩小|加宽|调高|调低|设为|设定|改成|增大|减小|压缩|扩展|拆分|提高|降低|减弱|增强|增设|添加|启用|移开|恢复|还给|保留|改为|限制|折叠|折行|换行|收缩|扩大|选取|对齐|显示|隐藏|省略|分区|移到|移至|移回|分开|固定|使用|统一|增加|减少|去掉|移除|分配|复用|调整|分离|保持|提供|设置|匹配|允许|至少|改用|自动|排列|选择|共享|排在|更新|记录|标明|绑定|避免|不超过|[<>]=?\s*\d/;

export function safeFactoryRule(draft: Omit<Rule, "id">) {
  const fields = [draft.title, draft.dont, draft.do, draft.graduation_hint, ...draft.components];
  return fields.every(value => !unsafe(value)) &&
    visualSubject.test(fields.slice(0, 3).join(" ")) &&
    concrete.test(draft.do) && draft.do.length >= 5 && draft.do !== draft.dont &&
    !/将本次反馈转为验收项|相关视口复现|改进用户体验|优化界面即可/.test(draft.do);
}

export function publicProposal(item: Proposal): Proposal | undefined {
  if (item.source.kind !== "factory-rework") return { ...item };
  const legacy = item.draft.dont.startsWith("避免再次出现该评审问题");
  if (item.id !== item.draft.id || !/^ap-[a-z0-9-]+$/.test(item.id)) return;
  let draft = item.draft;
  if (legacy) {
    if (unsafe(item.diffSummary) || unsafe(draft.dont.replace(/^避免再次出现该评审问题[：:]?/, "")) || unsafe(draft.title)) return;
    const extracted = learn("review", [item.diffSummary]);
    if (extracted.length !== 1) return;
    draft = item.status === "applied"
      ? { ...draft, title: extracted[0].draft.title, dont: extracted[0].draft.dont }
      : { ...extracted[0].draft, id: item.id };
  }
  if (!safeFactoryRule(draft)) return;
  const output: Proposal = { ...item, draft, source: { kind: "factory-rework", runId: "factory" },
    diffSummary: draft.dont.length + draft.do.length <= 2000 ? draft.dont + draft.do : draft.title };
  if (output.previousDraft && (!safeFactoryRule(output.previousDraft) ||
    output.previousDraft.dont.startsWith("避免再次出现该评审问题"))) {
    delete output.previousDraft;
    delete output.previousRefined;
  }
  return output;
}
