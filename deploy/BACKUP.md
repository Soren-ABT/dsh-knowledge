# Offline backup of standalone Knowledge

Use this procedure with the standalone Knowledge server and Node 24. A backup includes the configured Knowledge home and the exact startup JSON. It captures the catalog and access settings, SQLite database and recovery journals, managed originals, parsed artifacts, and saved import jobs together. The server's writer-lock database is regenerated in a restored home.

## Create and verify a snapshot

1. Stop the standalone KB and wait for shutdown. If using containers, stop the KB container and operate on the same persistent home with all other writers stopped. Use the same working directory as the server when its startup JSON contains a relative home path.
2. Run the command with the JSON actually used to start the server and a fresh destination outside its home. The backup refuses to proceed while the standalone writer holds the startup lock.
3. Verify the new backup, then copy it to private storage. Keep the manifest and its files together.

```sh
node deploy/backup.mjs backup /private/service/kb.json /private/backups/kb-2026-12-15
node deploy/backup.mjs verify /private/backups/kb-2026-12-15
```

Verification checks the file inventory and SHA-256 hashes, runs SQLite's integrity check in a scratch copy, and compares the database identity and counts with the catalog and ownership receipt. The output includes counts of filesystem bindings, scheduled directories and external originals. This is a checksum inventory. Keep a separately trusted digest of the manifest if the backup passes through an untrusted store.

The files contain unencrypted document content, access settings, and any credentials already stored in the profile or startup JSON. Restrict access to the backup location and the account's temporary directory. The command rejects symlinks and special files. Back up separately any required files outside the Knowledge home, such as environment configuration, certificate files, identity and group policy, secrets, external originals, and local models on custom paths.

## Restore into an isolated copy

1. Restore into a new directory, using the same release that wrote the backup. The CLI verifies the copied data before it writes a usable startup JSON. It refuses to replace an existing destination. It never starts the application.
2. Review external configuration and bindings before starting the validation copy. Use an isolated host or VM with external mounts disconnected and outbound access blocked during validation. The generated config binds to loopback on a dynamic port and omits gateway, bridge, TLS and remote planner settings. It preserves the original authentication mode. Supply approved test accounts and only the external auth inputs required for validation.
3. Start the validation copy with the generated JSON. Compare visible bases and document counts using the intended reader. Search a known passage and open the indexed text and Original. Compare retained PDF or other file bytes against an expected digest.
4. Keep the original service and backup available. Before putting the recovered copy into service, validate source locations and reader grants, rebind moved sources and review directory schedules. Start new imports or reindexes for jobs from a different home. Preserve the old job records and their original identity for audit and recovery.

```sh
node deploy/backup.mjs restore /private/backups/kb-2026-12-15 /private/validation/kb-recovered
node deploy/server.mjs /private/validation/kb-recovered/kb-config.json
```

A relocated directory import or reindex waits because its saved absolute home and database paths differ. Scheduled sync and refresh configuration is preserved, so the validation startup must be isolated from real sources. External-only originals require their original source and current authorization. A forced stop during a backup can leave an incomplete output directory; use a new destination after confirming that process has exited.

## Local evidence

```sh
node --test deploy/tests/backup.test.mjs
```

The fixture rejects a running writer, preserves a committed SQLite WAL and a saved import job, and restores the same indexed citation and original PDF bytes from a fresh home. It also rejects an incomplete or modified backup and verifies that restore leaves an existing target intact. Production VM snapshots, cross-host source rebinding, access-policy restoration against a real directory, and Windows qualification require separate runs.
