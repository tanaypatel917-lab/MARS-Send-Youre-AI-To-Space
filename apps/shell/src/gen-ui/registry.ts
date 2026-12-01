import { z } from "zod";

export const Id = z
  .string()
  .regex(/^[a-zA-Z][\w-]{0,47}$/)
  .refine((id) => !Object.hasOwn(Object.prototype, id));
const label = z.string().trim().min(1).max(120);
const title = label.optional();
const cell = z.union([
  z.string().max(400),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
const value = z.union([z.string().max(256), z.number().finite(), z.boolean()]);
const unique = (items: { id: string }[]) =>
  new Set(items.map((i) => i.id)).size === items.length;
const fieldBase = { id: Id, label };
const field = z
  .discriminatedUnion("type", [
    z
      .object({
        ...fieldBase,
        type: z.literal("text"),
        value: z.string().max(256).optional(),
      })
      .strict(),
    z
      .object({
        ...fieldBase,
        type: z.literal("toggle"),
        value: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        ...fieldBase,
        type: z.literal("slider"),
        min: z.number().int().safe(),
        max: z.number().int().safe(),
        value: z.number().int().safe().optional(),
      })
      .strict(),
    z
      .object({
        ...fieldBase,
        type: z.literal("select"),
        options: z.array(label).min(1).max(20),
        value: label.optional(),
      })
      .strict(),
  ])
  .refine((f) =>
    f.type === "slider"
      ? f.min < f.max &&
        (f.value === undefined || (f.value >= f.min && f.value <= f.max))
      : f.type !== "select" ||
        f.value === undefined ||
        f.options.includes(f.value),
  );

export const registry = {
  MetricGrid: z
    .object({
      title,
      metrics: z
        .array(
          z
            .object({
              label,
              value: z.union([label, z.number().finite()]),
              trend: z.enum(["up", "down", "flat"]).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(12),
    })
    .strict(),
  InteractiveTable: z
    .object({
      title,
      columns: z.array(label).min(1).max(12),
      rows: z.array(z.array(cell).max(12)).max(100),
    })
    .strict()
    .refine((t) => t.rows.every((r) => r.length === t.columns.length)),
  ActionGroup: z
    .object({
      title,
      actions: z
        .array(z.object({ id: Id, label }).strict())
        .min(1)
        .max(12)
        .refine(unique),
    })
    .strict(),
  ParameterForm: z
    .object({ title, fields: z.array(field).min(1).max(12).refine(unique) })
    .strict(),
  DiffViewer: z
    .object({ title, file: label, diff: z.string().min(1).max(16000) })
    .strict(),
};

export type ComponentName = keyof typeof registry;
export type Props<N extends ComponentName> = z.infer<(typeof registry)[N]>;
export type Component = {
  [N in ComponentName]: { name: N; props: Props<N> };
}[ComponentName];

function parseProps<N extends ComponentName>(name: N, data: unknown) {
  const parsed = registry[name].safeParse(data);
  // The schema is selected by the very same discriminant.
  return parsed.success
    ? ({ name, props: parsed.data } as Extract<Component, { name: N }>)
    : undefined;
}
export function validateComponent(name: string, data: unknown) {
  return Object.hasOwn(registry, name)
    ? parseProps(name as ComponentName, data)
    : undefined;
}

export const ActionSchema = z.discriminatedUnion("event", [
  z
    .object({
      componentId: Id,
      event: z.literal("choose"),
      payload: z.object({ id: Id }).strict(),
    })
    .strict(),
  z
    .object({
      componentId: Id,
      event: z.literal("selectRow"),
      payload: z.object({ rowIndex: z.number().int().min(0).max(99) }).strict(),
    })
    .strict(),
  z
    .object({
      componentId: Id,
      event: z.literal("submit"),
      payload: z
        .object({
          values: z
            .record(Id, value)
            .refine((v) => Object.keys(v).length <= 12),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      componentId: Id,
      event: z.enum(["accept", "reject"]),
      payload: z.null(),
    })
    .strict(),
]);
export type GenUIAction = z.infer<typeof ActionSchema>;

export function acceptsAction(
  component: Component,
  action: GenUIAction,
): boolean {
  switch (component.name) {
    case "DiffViewer":
      return action.event === "accept" || action.event === "reject";
    case "ActionGroup":
      return (
        action.event === "choose" &&
        component.props.actions.some((a) => a.id === action.payload.id)
      );
    case "InteractiveTable":
      return (
        action.event === "selectRow" &&
        action.payload.rowIndex < component.props.rows.length
      );
    case "ParameterForm": {
      if (action.event !== "submit") return false;
      const { values } = action.payload;
      return (
        Object.keys(values).length === component.props.fields.length &&
        component.props.fields.every((f) => {
          const v = values[f.id];
          switch (f.type) {
            case "text":
              return typeof v === "string";
            case "toggle":
              return typeof v === "boolean";
            case "slider":
              return (
                typeof v === "number" &&
                Number.isSafeInteger(v) &&
                v >= f.min &&
                v <= f.max
              );
            case "select":
              return typeof v === "string" && f.options.includes(v);
            default:
              return false;
          }
        })
      );
    }
    case "MetricGrid":
      return false;
  }
}
