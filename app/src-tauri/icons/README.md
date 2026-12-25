# App icon

`icon.svg` is the source. After changing it, run `pnpm tauri icon src-tauri/icons/icon.svg` in `app/` and
delete the `android` and `ios` folders and `64x64.png` it adds.

`icon.icns` needs the tile inside macOS's icon grid, with a margin around it. Make it from a copy of the SVG
with `viewBox="-100 -100 1224 1224"`, written to another folder with `-o`, and copy only the `.icns` here.
