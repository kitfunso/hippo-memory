import type { gitHubRepository } from './github-ingest.process.test.js';

declare const build: typeof gitHubRepository;
declare const maybe: boolean | undefined;
declare const extra: { nowx: number };

build({ full_name: 'acme/demo', private: false, owner: { login: 'acme' } });
build({ full_name: 'acme/demo', private: undefined, owner: { login: 'acme' } });
build({ full_name: 'acme/demo', private: maybe, owner: { login: 'acme' } });
// @ts-expect-error private is required at the call; pass undefined for an unknown visibility
build({ full_name: 'acme/demo', owner: { login: 'acme' } });
// @ts-expect-error name is required in GitHubRepository, so a call cannot erase its default
build({ full_name: 'acme/demo', private: false, owner: { login: 'acme' }, name: undefined });
// @ts-expect-error a spread of a variable with a key that GitHubRepository does not have is rejected
build({ full_name: 'acme/demo', private: false, owner: { login: 'acme' }, ...extra });
