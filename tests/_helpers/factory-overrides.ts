export type Overrides<T, O> = O & {
  [K in keyof O]: K extends keyof T ? (undefined extends T[K] ? O[K] : Exclude<O[K], undefined>) : O[K];
};
