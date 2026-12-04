/** Builds field groups that omit absent values at object and wire boundaries. */
type FieldBag = Record<PropertyKey, unknown>;

type Present<T, Absent> = {
  [K in keyof T as Extract<Absent, T[K]> extends never ? K : never]: T[K];
} & {
  [K in keyof T as Extract<Absent, T[K]> extends never ? never : K]?: Exclude<T[K], Absent>;
};

/** Copies enumerable own fields from a trusted field bag, omitting undefined and optionally null. */
export function optional<T extends FieldBag>(fields: T): Present<T, undefined>;
export function optional<T extends FieldBag>(fields: T, omitNull: true): Present<T, undefined | null>;
export function optional(fields: FieldBag, omitNull = false): object {
  const entries: [PropertyKey, unknown][] = [];
  for (const key of Reflect.ownKeys(fields)) {
    if (!Object.prototype.propertyIsEnumerable.call(fields, key)) continue;
    const value = fields[key];
    if (value === undefined || (omitNull && value === null)) continue;
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}
