/** Builds field groups that omit absent values at object and wire boundaries. */
type FieldBag = Record<PropertyKey, unknown>;

const brandChecks: readonly ((value: object) => void)[] = [
  (value) => Date.prototype.getTime.call(value),
  (value) => Map.prototype.has.call(value, undefined),
  (value) => Set.prototype.has.call(value, undefined),
  (value) => { Reflect.get(RegExp.prototype, "source", value); },
  (value) => Boolean.prototype.valueOf.call(value),
  (value) => Number.prototype.valueOf.call(value),
  (value) => String.prototype.valueOf.call(value),
  (value) => BigInt.prototype.valueOf.call(value),
  (value) => Symbol.prototype.valueOf.call(value),
];

/** Built-in brands survive prototype replacement. Probe them without reading any input fields. */
function hasBuiltInBrand(value: object): boolean {
  return Array.isArray(value) || ArrayBuffer.isView(value) || brandChecks.some((check) => {
    try {
      check(value);
      return true;
    } catch {
      return false;
    }
  });
}

type Present<T, Absent> = {
  [K in keyof T as Extract<Absent, T[K]> extends never ? K : never]: T[K];
} & {
  [K in keyof T as Extract<Absent, T[K]> extends never ? never : K]?: Exclude<T[K], Absent>;
};

/** Copies a plain field bag with enumerable own properties, omitting undefined and optionally null. */
export function optional<T extends FieldBag>(fields: T): Present<T, undefined>;
export function optional<T extends FieldBag>(fields: T, omitNull: true): Present<T, undefined | null>;
export function optional(fields: FieldBag, omitNull = false): object {
  const prototype: unknown = Object.getPrototypeOf(fields);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("optional() expects a plain field bag");
  }
  const keys = Reflect.ownKeys(fields);
  const requireEnumerable = (key: PropertyKey): void => {
    if (!Object.prototype.propertyIsEnumerable.call(fields, key)) {
      throw new TypeError("optional() expects enumerable own fields");
    }
  };
  // Validate before invoking getters, then verify each field is still own and enumerable when read.
  keys.forEach(requireEnumerable);
  if (hasBuiltInBrand(fields)) {
    throw new TypeError("optional() expects a plain field bag");
  }
  return Object.fromEntries(keys.flatMap((key) => {
    requireEnumerable(key);
    const value = fields[key];
    return value === undefined || (omitNull && value === null) ? [] : [[key, value]];
  }));
}
