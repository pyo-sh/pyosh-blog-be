// This native Node module is intentionally outside TypeScript's CommonJS
// transform. Native import() supports ESM-only remark packages on all Node 20
// releases. createRequire also keeps it outside Vitest's VM loader.
module.exports = () =>
  Promise.all([
    import("unified"),
    import("remark-parse"),
    import("remark-gfm"),
  ]).then(([{ unified }, { default: parse }, { default: gfm }]) =>
    unified().use(parse).use(gfm),
  );
