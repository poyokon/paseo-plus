import { registerHooks } from "node:module";

const root = new URL("../", import.meta.url).href;

export function registerLocalTs() {
  return registerHooks({
    resolve(specifier, context, next) {
      const parent = context.parentURL;
      if (
        parent?.startsWith(root) &&
        !parent.includes("/node_modules/") &&
        specifier.startsWith(".") &&
        !/\.tsx?$/.test(specifier)
      ) {
        return next(specifier + ".ts", context);
      }
      return next(specifier, context);
    },
  });
}
