import type { Overrides } from './factory-overrides.js';

interface Opts {
  now: number;
  name?: string;
}

declare function build<O extends Partial<Opts>>(o?: Overrides<Opts, O>): Opts;
declare function buildPartial<O extends Partial<Opts>>(o?: Overrides<Opts, O>): Partial<Opts>;
declare const partial: Partial<Opts>;
declare const maybe: number | undefined;

build();
build({ now: 1 });
build({ name: undefined });
buildPartial({ name: 'x' });
// @ts-expect-error an explicit undefined erases a required default
build({ now: undefined });
// @ts-expect-error a value that may be undefined erases a required default
build({ now: maybe });
// @ts-expect-error a Partial source may leave a required key out, and the spread keeps the hole
build(partial);
// @ts-expect-error a key that T does not have is a typo
build({ now: 1, nowx: 1 });
// @ts-expect-error a Partial result type keeps the required keys of the type it wraps
buildPartial({ now: undefined });
