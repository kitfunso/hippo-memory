### Fixed

- **`hippo recall --as-of` leaves out a note that was already replaced on that date.** It missed the replacement when the new text used other words or sat in the other store.
- **`hippo recall --as-of` with a plain date now includes the notes of that day.** The date was read as its first moment, so the whole day was left out. The day ends at midnight UTC.
- **A question that ends in "latest?" puts the newest note first.** The question mark switched the time order off.
- **A global note that matches half of your question no longer comes before the project note that matches all of it.** Each store counted rare words for itself. Both stores now use one count, also when only one of them has vectors.
