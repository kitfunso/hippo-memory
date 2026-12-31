### Fixed

- **A note that you delete also leaves hippo's record of a later summary of the same chat.** When a chat was open at the delete and a later summary of it said the words again, `hippo forget` kept them out of your notes. They could still stay in the store file, in the record of that summary: after its tenth item, in an item of more than 500 characters, or outside its list. Now such a record keeps no text. The notes that the summary gives are saved as before. Words that 3.46.0 left there go with your next `hippo forget`.
