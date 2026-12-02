### Internal

- **The security audit check passes again after 1 Dec 2026.** GitHub withdrew advisory GHSA-fc5q-39xc-vjpf (picomatch) on 19 Nov, so `npm audit` no longer reports it, but its allowlist entry stayed and its expiry date failed every CI run from 2 Dec. The entry is gone.
