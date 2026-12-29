import type { FactoryRun } from "../../shared/factory";
import { mask } from "../insights/privacy";
import type { Candidate } from "./store";

const frontend = /前端|界面|视觉|页面|样式|按钮|布局|弹窗|配色|暗色|组件|交互|导航|溢出|\b(?:ui|ux|client|web|frontend|react|css|vue|tsx|jsx|scss|svelte|accessibility)\b/i;

export function learn(run: FactoryRun, feedback: string[], paths: string[]): Candidate[] {
  const files = [...paths, ...run.plan?.affectedAreas ?? [], ...run.build?.changedFiles ?? [],
    ...run.diffStats?.files.map(file => file.path) ?? []];
  if (![run.title, run.requirement, ...files, ...feedback].some(text => frontend.test(text))) return [];
  return feedback.map(line => mask(line).trim().replace(/\s+/g, " ").slice(0, 600)).filter(Boolean).map(issue => {
    const overflow = /溢出|裁切|截断|overflow|重叠/i.test(issue);
    const colors = /对比度|颜色|配色|暗色|contrast/i.test(issue);
    const danger = /误触|危险|删除|破坏|抛弃|destructive/i.test(issue);
    const staticCheck = /硬编码|裸色|hardcoded|accessibilityRole/i.test(issue);
    const fix = overflow ? "按可用容器宽度折叠次要信息，长文本允许换行，列表标题限制行数。"
      : colors ? "从宿主主题派生前景与背景色，分别验证深浅主题的文字对比度。"
      : danger ? "将破坏性操作与主按钮分区，提交前确认对象，执行期间禁止重复触发。"
      : staticCheck ? "复用受控原语与主题令牌，并在静态检查中拦截新增违规。"
      : "将本次反馈转为验收项，修改后在相关视口复现并核对交互结果。";
    return {
      key: "factory:" + issue, source: { kind: "factory-rework", runId: run.id },
      diffSummary: issue,
      draft: {
        title: issue.slice(0, 60), category: overflow ? "layout" : colors ? "color" : "interaction",
        severity: /P0|阻断/i.test(issue) ? "P0" : "P1", platforms: ["plugin"], components: [danger ? "button" : "surface"],
        dont: "避免再次出现该评审问题：" + issue,
        do: fix, enforcement: staticCheck ? "gate2_static" : "gate3_visual",
        graduation_hint: staticCheck ? "对相关组件增加 AST 回归断言" : "宽窄视口与双主题复核原问题",
      },
    };
  });
}
