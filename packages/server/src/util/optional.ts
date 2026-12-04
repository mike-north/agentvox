/** Builds field groups that omit absent values at object and wire boundaries. */
type Present<T, Absent> = {
  [K in keyof T as Extract<Absent, T[K]> extends never ? K : never]: T[K];
} & {
  [K in keyof T as Extract<Absent, T[K]> extends never ? never : K]?: Exclude<T[K], Absent>;
};

/** Copies enumerable own fields, keeping null unless the caller also treats it as absent. */
export function optional<T extends object>(fields: T): Present<T, undefined>;
export function optional<T extends object>(fields: T, omitNull: true): Present<T, undefined | null>;
export function optional(fields: object, omitNull = false): object {
  return Object.fromEntries(Reflect.ownKeys(fields).flatMap((key) => {
    if (!Object.prototype.propertyIsEnumerable.call(fields, key)) return [];
    const value: unknown = (fields as Record<PropertyKey, unknown>)[key];
    return value === undefined || (omitNull && value === null) ? [] : [[key, value]];
  }));
}
