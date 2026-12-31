import type { DesignCheck } from "../../shared/factory";
import { safeVisualLine } from "../design-inbox/vision";

type Measurement = Exclude<DesignCheck["observed"], string>;
type Reading = Measurement["readings"][number];
type Target = Omit<Reading, "line"> & { op: "=" | ">=" | "<=" };

const dimensions: [string, RegExp][] = [
  ["padding-top", /\bpadding-?top\b|顶部内边距|上内边距|顶内边距|首行(?:距顶|顶部间距|间距)|顶部(?:间距|留白)|侧栏顶部(?!内|间|留)/g],
  ["row-gap", /\brow-?gap\b|(?:条目|项目|列表项|元素|行)(?:之间|间的|的)?(?:纵向|垂直)?间距|纵向间距|垂直间距|(?<!-)\bgap\b/g],
  ["column-gap", /\bcolumn-?gap\b|横向间距|水平间距|列间距/g],
  ["font-size", /font-size|字号|字体大小/g],
  ["border-radius", /border-radius|圆角(?:半径)?/g],
  ["width", /(?<!-)\bwidth\b|宽度/g],
  ["height", /(?<!-)\bheight\b|高度/g],
];
const units = "(?:px|dp|rem|em|%)(?![a-z])";
const quantity = "(-?\\d{1,6}(?:\\.\\d{1,6})?)\\s*(" + units + ")";
const digits = "零一二三四五六七八九";
function normalize(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/像素/g, "px")
    .replace(/([一二三四五六七八九]?)十([一二三四五六七八九]?)(?=\s*px)/g,
      (_, a, b) => String((a ? digits.indexOf(a) : 1) * 10 + digits.indexOf(b)))
    .replace(/[零一二三四五六七八九](?=\s*px)/g, d => String(digits.indexOf(d)));
}

function label(text: string) {
  for (const [name, pattern] of dimensions) text = text.replace(pattern, "{" + name + "}");
  return text;
}

const subjects = /\{[a-z-]+\}(?:\s*(?:和|及|与|、|以及)\s*\{[a-z-]+\})*/;
const comparison = /(?:是否)?(?:均|都)?(?:应当|应|须|需)?(至少|不小于|不低于|大于等于|>=|≥|至多|不超过|不大于|小于等于|<=|≤|等于|为|是|:|=)?/;
const scope = /(?:web|插件|桌面|移动端)?(?:侧边栏|侧栏|按钮|弹窗|对话框|导航|表单|列表|工具栏|卡片|页面|sidebar)?(?:css|样式表|样式)?(?:的)?/;
const targetStart = new RegExp("^(?:检查|测量|核对|验证|确认|检测)?:?" + scope.source + "$");
const targetJoin = new RegExp("^(?:[,;、。])?(?:并且|且|并|和|与|以及|及|同时)?" + scope.source + "$");
export function designTargets(check: string): Target[] {
  const text = normalize(check);
  if (/[{}]|(?:或|约|可能|大约|左右|不等|不得为|以上|以下|以外|之外)/.test(text)) return [];
  const targets: Target[] = [];
  const pattern = new RegExp("(" + subjects.source + ")\\s*" + comparison.source + "\\s*" + quantity, "g");
  const labeled = label(text);
  let end = 0;
  for (const match of labeled.matchAll(pattern)) {
    const context = labeled.slice(end, match.index).replace(/\s/g, "");
    if (!(end ? targetJoin : targetStart).test(context)) return [];
    end = match.index + match[0].length;
    const [, names, op, value, unit] = match;
    for (const [name] of names.matchAll(/[a-z-]+/g)) {
      targets.push({ metric: name, unit: unit as Reading["unit"], value: Number(value),
        op: /至少|不小于|不低于|大于等于|>=|≥/.test(op) ? ">=" :
          /至多|不超过|不大于|小于等于|<=|≤/.test(op) ? "<=" : "=" });
    }
  }
  if (!/^[\s。.?？]*$/.test(labeled.slice(end)) ||
      new Set(targets.map(t => t.metric)).size !== targets.length) return [];
  return targets;
}

const incomplete = /未|没|不曾|尚待|待查|待测|待核|无法|无证|缺少|没有|失败|不符|不一致|相悖|矛盾|并非|并不|不是|不确定|否认|是否/;
const hypothetical = /计划|准备|拟|将|打算|明天|稍后|预计|目标|要求|预期|应该|应为|建议|可能|或许|大概|约|猜|估|似乎|存疑|怀疑|假设|若|如果|尝试|希望|[?~]|\b(?:not|plan|expected|maybe|should|todo)\b/;
const indirect = /据称|自述|开发|转述|反馈|报告|全绿|测试通过|整体通过|声称/;
const inspection = /^(?:窄屏|宽屏)?(?:已(?:经)?|独立|实际|亲自|现场|逐项){0,3}(?:通过\s*getcomputedstyle\s*)?(?:实测|量得|测得|核对|复查|查阅|读取|查看|观察|比对|检视|审阅|取值|解析|对照|getcomputedstyle|(?:已|独立|实际)(?:测量|检查|验证))/;
const lineReference = /第\s*([1-9]\d*)\s*(?:[-–—至到]\s*([1-9]\d*)\s*)?行(?!距)|\.[a-z]+:[1-9]\d*(?![\d.a-z%-])/g;

function inspectionContext(rest: string) {
  const context = rest.replace(inspection, "")
    .replace(lineReference, (_, first, last) => last && Number(last) < Number(first) ? "{}" : "")
    .replace(/\b[a-z_-][a-z_/-]*\.(?:css|scss|less|html|tsx|jsx|vue)\b|(?:\b[a-z]+)?\.[a-z_-]+/g, " ")
    .replace(/\b(?:css|html|git|diff|dom|flex(?:-direction)?|column|row|grid|nav|a|px|getcomputedstyle)\b/g, " ")
    .replace(/样式表?|源码|文件|代码|差异|变更|侧边?栏|按钮|导航|列表|条目|链接|元素|容器|页面/g, " ")
    .replace(/布局|纵向|垂直|横向|水平|排列|显示|引入|采用|使用|直接|无(?:额外)?(?:外边距|margin)/g, " ")
    .replace(/实测|测得|读取|结果|实际|分别|以及|通过|均|都|为|值|的|与|及|和|并|且|了/g, " ");
  return /^[\s:;,.。()、]*$/.test(context);
}

function legacyReadings(observed: string, targets: Target[]): Reading[] | undefined {
  const text = normalize(observed).trim();
  if (!safeVisualLine(observed) || /[{}\r\n]/.test(text) || incomplete.test(text) ||
      hypothetical.test(text) || indirect.test(text) || !inspection.test(text)) return;

  const readings: Reading[] = [];
  const shorthand = new RegExp("(?<![a-z-])(padding|gap)\\s*(?:为|是|:|=)\\s*" + quantity +
    "((?:\\s+" + quantity + "){0,3})", "g");
  const expanded = text.replace(shorthand, (_, key, value, unit, more) => {
    if (key === "gap" && more.trim().split(/\s+/).length > 1) return "{}";
    return (key === "padding" ? "padding-top" : "row-gap") + ": " + value + unit;
  });
  const fact = new RegExp("(" + subjects.source + ")\\s*(?:实测|实际|测得)?(?:均|都)?(?:仅|为|是|等于|:|=)?\\s*" + quantity, "g");
  let rest = label(expanded).replace(fact, (_, names: string, value, unit) => {
    for (const [metric] of names.matchAll(/[a-z-]+/g)) readings.push({ metric, value: Number(value), unit });
    return "";
  });
  rest = rest.replace(new RegExp("(?:均|都)为\\s*" + quantity, "g"), (_, value, unit) =>
    readings.every(r => r.value === Number(value) && r.unit === unit) ? "" : "{}");
  if (!inspectionContext(rest)) return;
  if (readings.some(r => !targets.some(t => t.metric === r.metric))) return;
  return readings;
}

export function evidenceProblem(c: DesignCheck): string | undefined {
  const targets = designTargets(c.check);
  if (!targets.length) return "检查目标无法完整拆分为可比较的指标与数值，部分读数不足以验证全部条件，需人工核验";
  const data = c.observed;
  const legacy = typeof data === "string";
  if (legacy && normalize(data).trim() === normalize(c.check).trim()) return "回执仅复述检查项，缺少实际观察";
  const rows = legacy ? legacyReadings(data, targets) : data.readings;
  if (!rows) return "缺少可信的独立检查方法或明确的实际读数，请分项提供实测证据";
  if (!legacy) {
    if (data.method === "source" ? rows.some(r => !r.line) : !data.viewportWidth)
      return "源码检查需标明各项行号，渲染检查需提供视口宽度";
    if (data.method !== "source" && rows.some(r => r.unit !== "px")) return "渲染检查需使用实际像素读数";
    if (rows.length !== targets.length) return "实测指标数量与规则不符";
  }
  let matches = true;
  for (const { metric, value, unit, op } of targets) {
    const values = rows.filter(r => r.metric === metric);
    const actual = values[0]?.value;
    if (!values.length || values.some(r => r.unit !== unit || r.value !== actual) || !Number.isFinite(actual))
      return "实测指标缺失、单位不符或同一指标读数矛盾";
    matches &&= op === "=" ? actual === value : op === ">=" ? actual >= value : actual <= value;
  }
  if (matches !== c.passed) return "实测值与规则比较后和回执结论矛盾，请复查读数与通过状态";
}
