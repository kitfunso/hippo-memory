### Fixed

- The duplicate-candidate sort in sleep now compares a row with itself as equal, so its comparator is a total order. The invariant catalogue row I-0429 moves from broken to bounded.
