/**
 * Types computed from a manifest (`kodel plugin types` writes the manifest as a literal type, `kodel-plugin.d.ts`):
 * the names of the tools, checks and kinds of steps, and the values of their schemas. With the manifest as plain JSON
 * (`typeof import("./kodel-plugin.json")`) the names widen to `string` and every value reads as `Record<string,
 * unknown>`: nothing breaks, the compiler only knows less.
 */

type Simplify<T> = { [K in keyof T]: T[K] } & {};

type ScalarOf<S> = S extends { enum: readonly (infer E)[] }
  ? E
  : S extends { type: "string" }
    ? string
    : S extends { type: "number" | "integer" }
      ? number
      : S extends { type: "boolean" }
        ? boolean
        : unknown;

type PropOf<S> = S extends { type: "array"; items: infer I } ? ScalarOf<I>[] : ScalarOf<S>;

type RequiredOf<O> = O extends { required: readonly (infer R)[] } ? R & string : never;

type WithDefault<P> = {
  [K in keyof P]: P[K] extends { default: unknown } ? K : never;
}[keyof P];

/**
 * The value a schema of the manifest describes, as the plugin receives it: checked, the defaults filled in. A field
 * that is required or has a default is always there; the others may be absent.
 */
export type FromSchema<O> = O extends { properties: infer P }
  ? string extends keyof P
    ? Record<string, unknown>
    : Simplify<
        {
          -readonly [K in keyof P as K extends RequiredOf<O> | WithDefault<P> ? K : never]: PropOf<
            P[K]
          >;
        } & {
          -readonly [K in keyof P as K extends RequiredOf<O> | WithDefault<P> ? never : K]?: PropOf<
            P[K]
          >;
        }
      >
  : Record<string, unknown>;

/** What a manifest may look like to these types: every part optional, every name a string. */
export interface ManifestShape {
  id?: string;
  options?: unknown;
  tools?: readonly { name: string; input?: unknown }[];
  checks?: readonly { name: string; params?: unknown }[];
  steps?: readonly { name: string; settings?: unknown }[];
  auth?: readonly { name: string }[];
}

type ItemsOf<M, K extends string> = M extends { [P in K]?: readonly (infer T)[] } ? T : never;
type NameOf<T> = T extends { name: infer N extends string } ? N : never;
type Wide<N extends string> = [N] extends [never] ? string : string extends N ? string : N;

/** The names of the tools the manifest declares (`string` for a manifest the compiler does not know). */
export type ToolName<M> = Wide<NameOf<ItemsOf<M, "tools">>>;
export type CheckName<M> = Wide<NameOf<ItemsOf<M, "checks">>>;
export type StepName<M> = Wide<NameOf<ItemsOf<M, "steps">>>;
export type AuthName<M> = Wide<NameOf<ItemsOf<M, "auth">>>;

type Pick1<M, K extends string, N> = Extract<ItemsOf<M, K>, { name: N }>;

/** The arguments a tool's handler receives. */
export type ToolInput<M, N> = string extends N
  ? Record<string, unknown>
  : Pick1<M, "tools", N> extends { input: infer I }
    ? FromSchema<I>
    : Record<string, never>;

/** The params a check's handler receives. */
export type CheckParams<M, N> = string extends N
  ? Record<string, unknown>
  : Pick1<M, "checks", N> extends { params: infer I }
    ? FromSchema<I>
    : Record<string, never>;

/** The settings of a kind of step (`ctx.settings` in its hooks). */
export type StepSettings<M, N> = string extends N
  ? Record<string, unknown>
  : Pick1<M, "steps", N> extends { settings: infer I }
    ? FromSchema<I>
    : Record<string, never>;

/** The plugin's options (`ctx.options`), secrets included. */
export type OptionsOf<M> = M extends { options: infer O } ? FromSchema<O> : Record<string, unknown>;
