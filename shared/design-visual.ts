import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { botImageSchema } from "./bots";

const id = z.string().regex(/^[a-f0-9]{64}$/);
export const screenshot = botImageSchema.extend({ mimeType: z.literal("image/png") }).strict();
const line = z.string().trim().min(5).max(300).regex(/^[^\r\n\x00-\x1f<>]+$/);
export const suggestion = z.strictObject({ problem: line, advice: line, condition: line, check: line });
export const observation = suggestion.extend({
  region: z.enum(["左上", "中上", "右上", "左侧", "中央", "右侧", "左下", "中下", "右下"]),
  evidence: line.min(10),
});
export type Observation = z.infer<typeof observation>;
export const extractVisual = defineRpc({
  name: "design-inbox.visual-extract",
  input: z.strictObject({ id, consentTarget: z.string().min(1) }), output: observation,
});

export const project = z.object({ id: z.string().min(1), name: z.string() });
export type Project = z.infer<typeof project>;
export const scope = z.strictObject({
  projectId: project.shape.id, component: z.enum(["侧栏", "按钮", "弹窗", "导航", "表单", "列表", "工具栏", "卡片", "页面"]),
  platform: z.enum(["插件", "Web", "桌面", "移动"]),
});
export const projectRule = scope.extend({
  id, version: z.literal(1), draft: suggestion, adopted: z.iso.datetime(), paused: z.boolean(),
});
export type ProjectRule = z.infer<typeof projectRule>;
const change = z.discriminatedUnion("action", [
  scope.extend({ id, action: z.literal("confirm"), draft: suggestion }),
  z.strictObject({ id, action: z.enum(["ignore", "restore", "pause", "resume"]) }),
]);
export type Change = z.infer<typeof change>;
export const changeVisual = defineRpc({ name: "design-inbox.visual-change", input: change, output: z.boolean() });

export const material = z.strictObject({
  ignored: z.boolean().optional(), rule: projectRule.optional(),
  observation: observation.optional(), model: z.string().optional(),
  id, note: z.string().max(500), created: z.iso.datetime(), width: z.int(), height: z.int(),
});
export type Material = z.infer<typeof material>;
export const submitMaterial = defineRpc({
  name: "design-inbox.material", input: z.strictObject({ image: screenshot, note: material.shape.note }), output: material,
});
export const readImage = defineRpc({ name: "design-inbox.image", input: z.strictObject({ id }), output: screenshot });
export const visualList = defineRpc({
  name: "design-inbox.visual-list", input: z.strictObject({}), output: z.object({ projects: z.array(project), target: z.string(), materials: z.array(material) }),
});


const quality = z.object({
  task: z.string(), revision: z.int(), round: z.int(), itemId: z.string(), version: z.int(),
  state: z.enum(["已选用", "已送达", "待验证", "已验证", "未通过"]),
  builder: z.string().optional(), reviewer: z.string().optional(), reviewerId: z.string().optional(),
  file: z.string().optional(), observed: z.string().optional(), check: z.string(),
  reason: z.string().optional(),
});
export type Quality = z.infer<typeof quality>;
export const visualQuality = defineRpc({
  name: "design-inbox.visual-quality", input: z.strictObject({ id }), output: z.array(quality),
});

const lessonId = z.enum(["draft", "calendar", "type", "motion", "focus", "delete", "selection"]);
export type LessonId = z.infer<typeof lessonId>;
const bookmark = z.strictObject({ lesson: lessonId, saved: z.boolean() });
export type Bookmark = z.infer<typeof bookmark>;
export const favorites = defineRpc({
  name: "design-inbox.favorites", input: z.strictObject({ change: bookmark.optional() }), output: z.array(lessonId),
});

export const density = z.enum(["紧凑", "宽松"]);
export type Density = z.infer<typeof density>;
const preference = z.strictObject({
  projectId: project.shape.id.nullable(), density, paused: z.boolean(), revision: z.int().positive(),
});
export type Preference = z.infer<typeof preference>;
const preferenceChange = preference.extend({ revision: z.int().nonnegative() });
export const preferences = defineRpc({
  name: "design-inbox.preferences", input: z.strictObject({ change: preferenceChange.optional() }), output: z.array(preference),
});
