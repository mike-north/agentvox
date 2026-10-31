/**
 * Minimal stand-in for the `type-fest` types that `mermaid`'s published declarations import.
 *
 * `mermaid` lists `type-fest` only as a devDependency yet its `.d.ts` files import it, so a
 * consumer that does not install it (and, per policy, does not set `skipLibCheck`) fails to
 * type-check. Only the two helpers mermaid uses are declared, with the same semantics as
 * type-fest's `SetOptional` / `SetRequired`. Delete this file if `type-fest` becomes a
 * dependency of this package.
 *
 * @see https://github.com/sindresorhus/type-fest
 */
declare module "type-fest" {
  export type SetOptional<BaseType, Keys extends keyof BaseType> = Omit<BaseType, Keys> &
    Partial<Pick<BaseType, Keys>>;
  export type SetRequired<BaseType, Keys extends keyof BaseType> = Omit<BaseType, Keys> &
    Required<Pick<BaseType, Keys>>;
}
