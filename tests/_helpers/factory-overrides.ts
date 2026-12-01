export type Overrides<T, O> = O & {
  [K in keyof O]: K extends keyof T
    ? undefined extends T[K]
      ? O[K]
      : Record<never, never> extends Pick<O, K>
        ? never
        : Exclude<O[K], undefined>
    : never;
};
