### Fixed

- **`hippo recall --as-of` leaves out a note that was already replaced on that date.** It missed the replacement when the new text used other words or sat in the other store.
- **`hippo recall --as-of` with a plain date now includes the notes of that day.** The date was read as its first moment, so the whole day was left out. The day is your own day.
- **A question that ends in "latest?" puts the newest note first.** The question mark switched the time order off.
- **A global note that matches half of your question no longer comes before the project note that matches all of it.** Each store counted rare words for itself, and notes in a store without vectors got less than half of the score. Both stores now use one count, and a note in a store without vectors gains with each word of the question that it holds. In a store where only some notes have vectors, the others can still rank low: `hippo embed` adds the missing ones.
