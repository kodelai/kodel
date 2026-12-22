// Own tools as a plugin (TASK-YX58): one handler for each tool the manifest declares.
export default {
  setup(host) {
    host.tools.handle("add", async ({ a, b }) => ({ sum: Number(a) + Number(b) }));
    host.tools.handle("greet", async ({ name }, ctx) => {
      const token = ctx.options.token ?? "";
      return `${ctx.options.greeting ?? "Hello"}, ${name} (${token.length})`;
    });
    host.tools.handle("fail", async () => {
      throw new Error("this tool always fails");
    });
  },
};
