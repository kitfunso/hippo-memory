### Security

- **More passwords and keys written in ordinary sentences are now masked before they are stored.** This covers a password after "password is" or `DB_PASSWORD=`, symbols included, and a key after "API key:" or "access token is". A password with no digit or no capital letter is still not recognised. Memories saved earlier are not rewritten.
