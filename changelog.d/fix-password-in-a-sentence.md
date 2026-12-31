### Fixed

- **A password written in a sentence is now hidden before hippo stores it.** Hippo now finds forms such as "the password is ...", "password for ...: ..." and "use ... as the password", also without a capital letter. A password with no digit, or with fewer than 6 characters, stays readable. So does one shaped like a technical term, a date or a version (ABC-1234, sha512), and one in other words such as "set the password to ...".
