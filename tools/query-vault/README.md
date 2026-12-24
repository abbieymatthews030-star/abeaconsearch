# ABeaconSearch query archive

Successful GET requests with a nonempty q on /api/query, /api/search, /api/images and /api/answer produce independent events. Automated probes, pagination and multiple requests from a single search can create multiple records. Suggestions, invalid requests, raw headers, cookies and client addresses are excluded. Users can enter identifying information into query text. Only authorized operators should access the database.

The Worker encrypts each event with a random AES-256-GCM key wrapped using the operator public RSA-OAEP SHA-256 key. Cloudflare stores ciphertext, time and a delivery sequence in QueryBuffer. Background delivery errors do not block responses. The authenticated pull endpoint accepts the last committed sequence on each POST and returns up to 100 records. Undelivered events expire after seven days with hourly cleanup. Provider backups may retain encrypted data longer. The public configuration includes the public key and SHA-256 digest of a random 256-bit token. Never commit credentials or database files.

On the operator PC, Windows Task Scheduler runs ABeacon encrypted query sync every five minutes under the signed-in user. No inbound network port is needed. The directory is restricted to the operator account and SYSTEM. Windows DPAPI protects the private key and token. Code running as the same user can decrypt records. The SQLite file stores encrypted events and readable timestamps and sequence IDs. The sync process deletes records older than 30 days at startup. When the PC is offline or signed out, cleanup resumes on the next run.

Run the following in PowerShell as the original operator. The recent command prints sensitive text to the terminal. Avoid transcript logging and screen sharing.

    $vault = "$env:LOCALAPPDATA\ABeaconVault\vault.mjs"
    node $vault sync
    node $vault verify
    node $vault recent
    Get-ScheduledTaskInfo -TaskName 'ABeacon encrypted query sync'

Verify decrypts up to 20 recent records and prints counts only. Recent prints up to 20 records. Keep credentials.dpapi with the original Windows profile. Losing the key makes existing records unreadable. Do not initialize a new key over the original or reset the Cloudflare sequence. Before changing ownership, disable logging and drain the buffer. Remove VAULT_PUBLIC_KEY from the deployed Worker configuration to stop new collection. Review applicable privacy obligations and update notices before changing scope or retention.
