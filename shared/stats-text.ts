type Params = Record<string, unknown>;

export function t(template: string, params: Params) {
  return template.replace(/\{(\w+)\}/g, (_match, key: string) => String(params[key] ?? ""));
}
