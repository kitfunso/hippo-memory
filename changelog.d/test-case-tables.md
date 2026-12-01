### Internal

- **Test cases with the same body are now `it.each` tables.** In 43 test files, 51 groups of `it` or `test` cases that differed only in string and number literals became one table each, with one row per case. Each column has a name that says what it holds, no table has more than five parameters, and no two columns repeat each other. The test names, the test count and every case body are unchanged, and the test files hold 260 fewer code lines.
