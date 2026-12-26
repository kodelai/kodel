/**
 * The entry of the test tracker plugin: the testkit's in-memory adapter behind `host.tasks.provide`.
 * `writeMemoryTracker` bundles it into one self-contained file, as a plugin's author would.
 */
import { MemoryTaskAdapter } from "../../../testkit/src/memory-task-adapter";

interface Host {
  tasks: { provide(impl: Record<string, unknown>): void };
}

interface Ctx {
  options: Record<string, unknown>;
}

const a = new MemoryTaskAdapter();

export default {
  setup(host: Host) {
    host.tasks.provide({
      resolveKey: (i: string, o: never) => a.resolveKey(i, o),
      schema: (q: never, o: never) => a.schema(q, o),
      create: (t: never, o: never) => a.create(t, o),
      get: (k: string, o: never) => a.get(k, o),
      list: (f: never, o: never) => a.list(f, o),
      update: (k: string, p: never, o: never) => a.update(k, p, o),
      approve: (k: string, s: string, o: never) => a.approve(k, s, o),
      verify: async (ctx: Ctx) =>
        ctx.options.token === "good" || !ctx.options.need_token
          ? []
          : [{ message: "the token is not accepted" }],
    });
  },
};
