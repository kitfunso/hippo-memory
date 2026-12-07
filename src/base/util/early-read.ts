type Settled<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

export interface EarlyRead<T> {
  readonly take: () => Promise<T>;
}

export function earlyRead<T>(read: Promise<T>): EarlyRead<T> {
  const settled: Promise<Settled<T>> = read.then(
    (value) => ({ ok: true, value }),
    (cause: unknown) => ({ ok: false, error: cause }),
  );
  return {
    take: async () => {
      const result = await settled;
      if (result.ok) return result.value;
      throw result.error;
    },
  };
}
