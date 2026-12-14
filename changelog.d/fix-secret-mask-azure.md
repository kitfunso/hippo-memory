### Fixed

- **Secret masking now hides Entra client secrets and Azure and Okta keys in text that leaves the machine.** Before, `AZURE_CLIENT_SECRET=Abc8Q~...`, an `AZURE_STORAGE_KEY=` value, an Azure `AccountKey=`, a `SharedAccessKey=` with no digit, a SAS `sig=` in a URL query and an `Authorization: SSWS` Okta header all passed through the session handover and the write-time redaction. Now the strict redaction masks each of them. Stored-memory flagging gains only the Entra secret shape and the Azure storage key shape.
