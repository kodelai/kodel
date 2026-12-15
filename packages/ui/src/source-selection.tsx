/** @jsxImportSource preact */
/**
 * The Filters and Order of a task source's form (TASK-NXKZ, `docs/tasks.md`, "Which tasks a source brings"): which open
 * tasks come to the Backlog and in what order, with the count of what the filters take. The fields and their values
 * come from the tracker through the node; the form keeps the ids and shows the names.
 */
import type {
  SourceCountView,
  SourceQueryFieldsView,
  SourceQueryFieldView,
  SourceQueryTargetInput,
  SourceSelectionView,
} from "@kodel-ai/node-client";
import { useEffect, useRef, useState } from "preact/hooks";
import { useClient } from "./context";
import { Picker } from "./picker";
import { PLAIN_TEXT } from "./prompt";
import {
  countWords,
  type FilterRow,
  fieldWords,
  filterGroups,
  MAX_FILTERS,
  MAX_ORDER,
  ME,
  NONE,
  newFilter,
  type Op,
  opWords,
  type SelectionForm,
  sortFields,
  storedOf,
  toggleValue,
  valueWords,
} from "./source-form-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The fields of a source's tracker, asked once per target; `error` says why there are none. */
export function useSourceFields(
  project: string,
  target: SourceQueryTargetInput | undefined,
): { fields?: SourceQueryFieldsView; error?: string; loading: boolean } {
  const api = useClient();
  const key = target === undefined ? "" : JSON.stringify(target);
  const [state, setState] = useState<{
    key: string;
    fields?: SourceQueryFieldsView;
    error?: string;
  }>({ key: "" });
  useEffect(() => {
    if (target === undefined) return;
    let live = true;
    setState({ key });
    api.sourceQueryFields(project, target).then(
      (fields) => live && setState({ key, fields }),
      (e) => live && setState({ key, error: messageOf(e) }),
    );
    return () => {
      live = false;
    };
  }, [project, key]);
  if (target === undefined) return { loading: false };
  const current = state.key === key;
  return {
    ...(current && state.fields ? { fields: state.fields } : {}),
    ...(current && state.error !== undefined ? { error: state.error } : {}),
    loading: !current || (state.fields === undefined && state.error === undefined),
  };
}

/** The two blocks of a source's selection: Filters, with the count, and Order. */
export function SelectionBlocks(props: {
  project: string;
  target: SourceQueryTargetInput;
  fields?: SourceQueryFieldsView;
  fieldsError?: string;
  loading: boolean;
  /** What the source's tasks are called ("issues", "tasks"). */
  noun: string;
  /** The source's name in the line that says the order is its own. */
  sourceName: string;
  form: SelectionForm;
  /** The selection as saved, for the names of its fields while the tracker cannot be asked. */
  saved?: SourceSelectionView;
  problems: Record<string, string>;
  onChange(form: SelectionForm): void;
}) {
  const { fields, form } = props;
  const set = (change: Partial<SelectionForm>) => props.onChange({ ...form, ...change });
  const savedName = (id: string) =>
    props.saved?.where?.find((c) => c.field === id)?.name ??
    props.saved?.order?.find((k) => k.field === id)?.name;

  return (
    <>
      <section class="ws-src-block" id="ws-source-filters" aria-labelledby="ws-source-filters-h">
        <div class="ws-src-blockhead">
          <div>
            <h4 id="ws-source-filters-h">Filters</h4>
            <p class="ws-src-help">
              Which open {props.noun} come to the Backlog: each must meet every filter.
            </p>
          </div>
          {fields !== undefined ? (
            <MatchCounter
              project={props.project}
              target={props.target}
              form={form}
              noun={props.noun}
              valid={Object.keys(props.problems).every((k) => !k.startsWith("filter:"))}
            />
          ) : null}
        </div>
        {props.loading ? <p class="ws-faint">Reading the tracker's fields…</p> : null}
        {props.fieldsError !== undefined ? (
          <p class="ws-src-help" id="ws-source-fields-error">
            {props.fieldsError}
          </p>
        ) : null}
        {form.filters.length > 0 ? (
          <ul class="ws-src-rows" aria-label="Filters">
            {form.filters.map((row, n) => (
              <FilterLine
                key={`${row.field}:${n}`}
                project={props.project}
                target={props.target}
                row={row}
                fields={fields}
                savedName={savedName(row.field)}
                problem={props.problems[`filter:${n}`]}
                onChange={(next) =>
                  set({ filters: form.filters.map((r, i) => (i === n ? next : r)) })
                }
                onRemove={() => set({ filters: form.filters.filter((_, i) => i !== n) })}
              />
            ))}
          </ul>
        ) : fields !== undefined ? (
          <p class="ws-src-help">No filter: every open {props.noun.replace(/s$/, "")} comes.</p>
        ) : null}
        {fields !== undefined && form.filters.length < MAX_FILTERS ? (
          <AddFilter
            project={props.project}
            target={props.target}
            fields={fields}
            onAdd={(row) => set({ filters: [...form.filters, row] })}
          />
        ) : null}
      </section>

      <section class="ws-src-block" id="ws-source-order" aria-labelledby="ws-source-order-h">
        <div class="ws-src-blockhead">
          <div>
            <h4 id="ws-source-order-h">Order</h4>
            <p class="ws-src-help">
              The Backlog shows {props.sourceName} in this order; a tie goes to the next line.
            </p>
          </div>
        </div>
        {form.order.length > 0 ? (
          <ol class="ws-src-rows" aria-label="Order">
            {form.order.map((row, n) => {
              const options = fields ? sortFields(fields) : [];
              const field = options.find((f) => f.id === row.field);
              const problem = props.problems[`order:${n}`];
              return (
                <li key={`${row.field}:${n}`} class="ws-src-row" data-order={row.field}>
                  <span class="ws-src-num">{n + 1}</span>
                  <Picker
                    class="ws-src-pick ws-src-rowfield"
                    label={`Sort line ${n + 1}: field`}
                    value={row.field}
                    placeholder={fieldWords(row.field, fields, savedName(row.field))}
                    options={options.map((f) => ({ value: f.id, label: f.name }))}
                    disabled={fields === undefined}
                    onChange={(v) => {
                      const next = options.find((f) => f.id === v);
                      set({
                        order: form.order.map((r, i) =>
                          i === n ? { field: v, dir: next?.sort?.[0]?.dir ?? "desc" } : r,
                        ),
                      });
                    }}
                  />
                  <Picker
                    class="ws-src-pick ws-src-rowdir"
                    label={`Sort line ${n + 1}: direction`}
                    value={row.dir}
                    placeholder={row.dir === "asc" ? "Ascending" : "Descending"}
                    options={(field?.sort ?? []).map((s) => ({ value: s.dir, label: s.label }))}
                    disabled={field === undefined}
                    onChange={(v) =>
                      set({
                        order: form.order.map((r, i) =>
                          i === n ? { ...r, dir: v as "asc" | "desc" } : r,
                        ),
                      })
                    }
                  />
                  <button
                    type="button"
                    class="ws-src-x"
                    aria-label={`Remove sort line ${n + 1}`}
                    onClick={() => set({ order: form.order.filter((_, i) => i !== n) })}
                  >
                    ×
                  </button>
                  {problem !== undefined ? <p class="ws-bad ws-src-rowbad">{problem}</p> : null}
                </li>
              );
            })}
          </ol>
        ) : fields !== undefined ? (
          <p class="ws-src-help">The tracker's own order: most important first, then oldest.</p>
        ) : null}
        {fields !== undefined && form.order.length < MAX_ORDER
          ? (() => {
              const free = sortFields(fields).find(
                (f) => !form.order.some((r) => r.field === f.id),
              );
              return free === undefined ? null : (
                <button
                  type="button"
                  class="ws-btn ws-src-addrow"
                  id="ws-source-order-add"
                  onClick={() =>
                    set({
                      order: [
                        ...form.order,
                        { field: free.id, dir: free.sort?.[0]?.dir ?? "desc" },
                      ],
                    })
                  }
                >
                  {form.order.length === 0 ? "+ Sort by" : "+ Then by"}
                </button>
              );
            })()
          : null}
      </section>
    </>
  );
}

function FilterLine(props: {
  project: string;
  target: SourceQueryTargetInput;
  row: FilterRow;
  fields?: SourceQueryFieldsView;
  savedName?: string;
  problem?: string;
  onChange(row: FilterRow): void;
  onRemove(): void;
}) {
  const { row, fields } = props;
  const field = fields?.fields.find((f) => f.id === row.field);
  const [choosing, setChoosing] = useState(false);
  const name = fieldWords(row.field, fields, props.savedName);
  return (
    <li class="ws-src-row" data-filter={row.field}>
      <span class="ws-src-rowname">{name}</span>
      <Picker
        class="ws-src-pick ws-src-rowop"
        label={`${name}: how it compares`}
        value={row.op}
        placeholder={opWords(row.op, row.values.length > 1)}
        options={(field?.ops ?? [row.op]).map((op) => ({
          value: op,
          label: opWords(op, op !== "is"),
        }))}
        disabled={field === undefined}
        onChange={(v) => props.onChange({ ...row, op: v as Op })}
      />
      <span class="ws-src-chips">
        {row.values.map((value) => (
          <span key={value} class="ws-src-chip" data-value={value}>
            {valueWords(row, value, fields)}
            <button
              type="button"
              aria-label={`Remove ${valueWords(row, value, fields)}`}
              onClick={() =>
                props.onChange(
                  toggleValue(row, { id: value, name: valueWords(row, value, fields) }),
                )
              }
            >
              ×
            </button>
          </span>
        ))}
        {field !== undefined ? (
          <span class="ws-src-pop-anchor">
            <button
              type="button"
              class="ws-src-chip add"
              aria-label={`Add a value to ${name}`}
              aria-expanded={choosing}
              onClick={() => setChoosing(!choosing)}
            >
              +
            </button>
            {choosing ? (
              <div class="ws-src-pop">
                <ValueChooser
                  project={props.project}
                  target={props.target}
                  field={field}
                  fields={fields as SourceQueryFieldsView}
                  row={row}
                  onChange={props.onChange}
                  onDone={() => setChoosing(false)}
                />
              </div>
            ) : null}
          </span>
        ) : null}
      </span>
      <button
        type="button"
        class="ws-src-x"
        aria-label={`Remove the filter on ${name}`}
        onClick={props.onRemove}
      >
        ×
      </button>
      {row.field === "assignee" && row.values.includes(ME) ? (
        <span class="ws-src-help ws-src-rownote">Issues kodel creates are assigned to you.</span>
      ) : null}
      {props.problem !== undefined ? <p class="ws-bad ws-src-rowbad">{props.problem}</p> : null}
    </li>
  );
}

/** "+ Add filter": first the field, by group, then its values; the filter joins the list when it has one. */
function AddFilter(props: {
  project: string;
  target: SourceQueryTargetInput;
  fields: SourceQueryFieldsView;
  onAdd(row: FilterRow): void;
}) {
  const [open, setOpen] = useState(false);
  const [field, setField] = useState<SourceQueryFieldView | undefined>(undefined);
  const [row, setRow] = useState<FilterRow | undefined>(undefined);
  const box = useRef<HTMLDivElement>(null);
  const close = () => {
    setOpen(false);
    setField(undefined);
    setRow(undefined);
  };
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) close();
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  return (
    <div class="ws-src-pop-anchor" ref={box}>
      <button
        type="button"
        class="ws-btn ws-src-addrow"
        id="ws-source-filter-add"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
      >
        + Add filter
      </button>
      {open ? (
        <div class="ws-src-pop wide" id="ws-source-filter-pop">
          {field === undefined || row === undefined ? (
            <div class="ws-src-popcol">
              <p class="ws-src-popstep">1 · Field</p>
              {filterGroups(props.fields).map((g) => (
                <div key={g.id} class="ws-src-popgroup">
                  <p class="ws-src-popgroupname">{g.name}</p>
                  {g.fields.map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      class="ws-src-popitem"
                      data-field={f.id}
                      onClick={() => {
                        setField(f);
                        setRow(newFilter(f));
                      }}
                    >
                      <span>{f.name}</span>
                      {f.values !== undefined && f.values.length > 0 ? (
                        <span class="ws-src-popnote">
                          {f.values
                            .slice(0, 4)
                            .map((v) => v.name)
                            .join(" · ")}
                        </span>
                      ) : null}
                    </button>
                  ))}
                </div>
              ))}
            </div>
          ) : (
            <div class="ws-src-popcol">
              <p class="ws-src-popstep">
                2 · {field.name}{" "}
                <button type="button" class="ws-linkish" onClick={() => setField(undefined)}>
                  Change the field
                </button>
              </p>
              <ValueChooser
                project={props.project}
                target={props.target}
                field={field}
                fields={props.fields}
                row={row}
                onChange={setRow}
                onDone={() => {
                  if (row.values.length > 0) props.onAdd(row);
                  close();
                }}
                doneLabel="Add the filter"
                doneWhy={row.values.length === 0 ? "Pick at least one value" : undefined}
              />
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** The values of a field to tick: its short list, or a search of a long one; "Me" and "No value" where they apply. */
function ValueChooser(props: {
  project: string;
  target: SourceQueryTargetInput;
  field: SourceQueryFieldView;
  fields: SourceQueryFieldsView;
  row: FilterRow;
  onChange(row: FilterRow): void;
  onDone(): void;
  doneLabel?: string;
  doneWhy?: string;
}) {
  const api = useClient();
  const { field, row } = props;
  const [q, setQ] = useState("");
  const [found, setFound] = useState<{ id: string; name: string; description?: string }[]>(
    field.values ?? [],
  );
  const [error, setError] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (field.search_values !== true) return;
    let live = true;
    const timer = setTimeout(() => {
      api.sourceQueryValues(props.project, props.target, field.id, q.trim()).then(
        (values) => {
          if (!live) return;
          setFound(values);
          setError(undefined);
        },
        (e) => live && setError(messageOf(e)),
      );
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [field.id, q]);
  const extra: { id: string; name: string; note?: string }[] = [];
  if (field.kind === "user" && props.fields.me !== undefined) {
    extra.push({ id: ME, name: `@${props.fields.me.name}`, note: "you, from the sign-in" });
  }
  const none: { id: string; name: string; note?: string }[] =
    field.none_value === true ? [{ id: NONE, name: "No value" }] : [];
  const list = [
    ...extra,
    ...found
      .filter((v) => q.trim() === "" || v.name.toLowerCase().includes(q.trim().toLowerCase()))
      .map((v) => ({ id: v.id, name: v.name, ...(v.description ? { note: v.description } : {}) })),
    ...none,
  ];
  return (
    <div class="ws-src-values" data-values-of={field.id}>
      {field.search_values === true || (field.values?.length ?? 0) > 8 ? (
        <input
          class="ws-ap-input ws-src-input"
          aria-label={`Find ${field.name.toLowerCase()}`}
          placeholder="Type to find"
          value={q}
          {...PLAIN_TEXT}
          onInput={(e) => setQ((e.target as HTMLInputElement).value)}
        />
      ) : null}
      <div class="ws-src-valuelist">
        {list.map((v) => (
          <label key={v.id} class="ws-src-value" data-value={v.id}>
            <input
              type="checkbox"
              checked={row.values.includes(v.id)}
              onChange={() => props.onChange(toggleValue(row, { id: v.id, name: v.name }))}
            />
            <span>{v.name}</span>
            {v.note !== undefined ? <span class="ws-src-popnote">{v.note}</span> : null}
          </label>
        ))}
        {list.length === 0 ? <p class="ws-src-help">Nothing found.</p> : null}
      </div>
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      <div class="ws-src-acts">
        <button
          type="button"
          class="ws-btn primary"
          disabled={props.doneWhy !== undefined}
          title={props.doneWhy ?? ""}
          onClick={props.onDone}
        >
          {props.doneLabel ?? "Done"}
        </button>
        {props.doneWhy !== undefined ? <span class="ws-src-why">{props.doneWhy}</span> : null}
      </div>
    </div>
  );
}

/**
 * "N of M issues" for the filters as they are now: asked half a second after the last change, one question at a
 * time, an older answer dropped. While a newer question waits, the last number stays greyed with "counting…": a
 * tracker may take many seconds, and a bare old number would read as the count of the filters on the screen. A
 * refusal keeps the last number, greyed, with what the tracker said.
 */
function MatchCounter(props: {
  project: string;
  target: SourceQueryTargetInput;
  form: SelectionForm;
  noun: string;
  valid: boolean;
}) {
  const api = useClient();
  const where = storedOf({ filters: props.form.filters, order: [] }, undefined).where ?? [];
  const key = JSON.stringify(where);
  const [count, setCount] = useState<SourceCountView | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const asked = useRef(0);
  useEffect(() => {
    // Every change ends the question before it, a half-edited form too: an answer still on its way would show the
    // count of filters that are no longer there.
    const id = ++asked.current;
    if (!props.valid) {
      setPending(false);
      return;
    }
    setPending(true);
    const timer = setTimeout(() => {
      api.sourceQueryCount(props.project, props.target, where).then(
        (c) => {
          if (id !== asked.current) return;
          setCount(c);
          setError(undefined);
          setPending(false);
        },
        (e) => {
          if (id !== asked.current) return;
          setError(messageOf(e));
          setPending(false);
        },
      );
    }, 500);
    return () => clearTimeout(timer);
  }, [key, props.valid, JSON.stringify(props.target)]);
  return (
    <span
      class={`ws-src-count${error !== undefined || !props.valid || (pending && count !== undefined) ? " stale" : ""}`}
      aria-busy={pending}
      id="ws-source-count"
      title={error ?? ""}
    >
      {count === undefined
        ? error === undefined
          ? "Counting…"
          : ""
        : countWords(count, props.noun)}
      {pending && count !== undefined ? <span class="ws-src-help"> counting…</span> : null}
      {error !== undefined && !pending ? (
        <span class="ws-src-help"> {shortError(error)}</span>
      ) : null}
    </span>
  );
}

const shortError = (message: string): string =>
  /rate|wait/i.test(message) ? "the tracker asks to wait" : "cannot count now";
