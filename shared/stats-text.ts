type Params = Record<string, unknown>;

export function tParts(template: string, params: Params) {
  return template.split(/\{(\w+)\}/).map((value, index) => index % 2
    ? { text: String(params[value] ?? ""), param: value }
    : { text: value, param: undefined });
}

export function t(template: string, params: Params) {
  return tParts(template, params).map(part => part.text).join("");
}
