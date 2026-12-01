### Internal

- **Test cases with the same body are now `it.each` tables.** In 44 test files, 53 groups of `it` or `test` cases that differed only in string and number literals became one table each, with one row per case. The test names, the test count and every case body are unchanged, and the test files hold 250 fewer code lines.
