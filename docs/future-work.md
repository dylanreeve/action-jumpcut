# Future Work

Candidates identified while implementing markers-only support; none are required for the current request.

- **Continue-on-error batch mode**: `runCli` currently fails fast on the first error. A batch mode could process all pairs and report failures at the end with a non-zero exit code if any failed.
- **`--output` as directory or template**: currently rejected with multiple proxies. Could accept an output directory (deriving `<stem>_highlights_t<threshold>.xml` per input) or a name template.
- **Per-file `--name`**: currently one sequence name applies to every file in a run.
- **Avid marker input parsing**: read Avid `.txt`/`.xml` marker files to feed pre-existing markers instead of re-detecting motion.
- **`avid-xml` marker output**: add an Avid-style `<Markers>` XML flavor alongside the existing `.txt` emitter.
