import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

export function serverPaseo(server: PluginServerContext) {
  return (server as PluginServerContext & Partial<PluginHandlerContext>).paseo;
}

export function backgroundPaseo(server: PluginServerContext, context: Pick<PluginHandlerContext, "paseo">) {
  return serverPaseo(server) ?? context.paseo;
}
