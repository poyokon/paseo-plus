export function mask(value: string): string {
  return value.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, "[私钥]")
    .replace(/(\b[a-z][\w+.-]{0,24}:\/\/)[^/\s?#@]*@/gi, "$1[凭据]@")
    .replace(/\b(?:set-)?cookie[ \t]*:[^\r\n]*/gi, "[敏感字段]")
    .replace(/\bbearer[ \t]+[a-z0-9._~+/-]+=*|\bbasic[ \t]+(?=[a-z0-9._~+/-]*[0-9._~+/=-])[a-z0-9._~+/-]+=*/gi, "[授权]")
    .replace(/(?:--(?:token|password|api-key|secret|access-token)[ \t]+|(?:[\w.-]{0,64}(?:password|passphrase|passwd|pwd|secret|token|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|cookie|authorization|credentials?|signature|session[-_]?id|client[-_]?secret|auth[-_]?key)|密码|密钥|令牌)["']?[ \t]*(?:[:=：]|%3d))[ \t]*(?:(?:bearer|basic)[ \t]+)?(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s"',;&，。；]+)/gi, "[敏感字段]")
    .replace(/\b(?:(?:sk|pk|rk|xai)[_-][\w-]{8,}|gh[pousr]_[\w-]{8,}|github_pat_[\w-]+|xox[baprs]-[\w-]+|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{25,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|npm_[\w-]{12,}|glpat-[\w-]+)\b/g, "[密钥]");
}

export function clean<T>(data: T): T {
  return JSON.parse(JSON.stringify(data, (_, value) => typeof value === "string" ? mask(value) : value));
}

export class InsightError extends Error {}
export function explain(error: unknown) {
  return error instanceof InsightError ? error.message : "分析失败，请检查引擎、轨迹或存储后重试";
}
