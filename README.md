# Quiet Checklists

Quiet Checklists is a compact checklist manager for WebXDC. It keeps multiple checklists in one app and lets each checklist remain personal or be deliberately shared through the WebXDC host.

Quiet Checklists is part of the **Quiet** series of small, focused apps created by **MapleDiss**. The Quiet series is intended to reduce dependence on privacy-invasive and attention-hijacking software by keeping useful tools small, calm, private by default, and free of advertising or engagement tricks.

## Features

- Multiple named checklists in one WebXDC app
- Personal and selectively shared checklists
- Sections within checklists
- Item details, priorities, and due dates
- Bulk item entry
- Long-press manual reordering of items and checklist cards
- Manual, priority, newest, due-date, and alphabetical sorting
- Add new items at the top or bottom
- Compact and comfortable display modes
- Search across checklists and within a checklist
- Pin, duplicate, archive, restore, and reset checklists
- Move or copy items between lists and sections
- JSON backup and restore
- Text export in the same order shown on screen
- Incremental shared updates with recovery checkpoints
- No external service, login, advertising, or tracking required by the app

## Sharing

A checklist is personal unless sharing is enabled for that checklist.

When sharing is enabled, changes are synchronized through the WebXDC host. In a private self-only conversation or saved-messages area, this can be used to synchronize a checklist across the user's own devices. In a group or other shared conversation, the checklist is shared with the other participants in that WebXDC instance.

Imported backup lists are restored as personal. To resume synchronization after a restore, open each checklist, choose **Edit checklist**, and enable sharing again.

## Building

The repository contains readable source files. The production build is deliberately optimized for a very small `.xdc` package while preserving the readable source.

Run:

```sh
./build.sh
```

The build requires Node.js, TypeScript (`tsc`), and Acorn. See `BUILD_NOTES.txt` for build details.

For multi-client WebXDC testing, the official [`webxdc-dev`](https://github.com/webxdc/webxdc-dev) simulator can run either the source directory or the generated `.xdc` package.

## License

Quiet Checklists is released under the [Unlicense](LICENSE).

## Issues and suggestions

Use [GitHub Issues](https://github.com/MapleDiss/quiet-checklists/issues) for bug reports and suggestions. Do not include private or sensitive information in a public issue.
