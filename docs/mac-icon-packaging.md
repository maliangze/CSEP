# Mac Icon Packaging

The macOS application has two icon representations:

- `build/desktop-icon.icns`: multi-resolution fallback for older macOS releases,
  with the mark already composited on a rounded white plate.
- `build/mac-icon.icon`: layered Icon Composer source for current macOS. Its
  background is white; `Assets/mark.png` contains only the brand mark on a
  transparent 1024-pixel canvas.

The Yutong Shuyun artwork is raster, so the layered source uses the transparent
PNG directly. The old artwork had SVG strokes that could be clipped at their
centerline during compilation (`1b871646` fixed them with filled paths).
Keep the foreground transparent and padded; do not add a pre-rendered tile or
shadow to it. Rebuild the legacy ICNS and Windows/Linux desktop assets from the
same mark when changing it.

## Building From Windows

Icon Composer does not need to run on the developer's Windows computer. The
source directory and JSON can be edited locally. The release workflow selects
Xcode 26 on its macOS runner and runs `scripts/mac-icon.test.mjs` before fetching
the large speech assets. On that runner, the test includes a real Apple compiler
check; on Windows and Linux that specific check is skipped.

During `afterPack`, `scripts/mac-icon.mjs` compiles the source with `xcrun actool`,
copies `Assets.car` into the application's resources, and adds `CFBundleIconName`
to `Info.plist`. This runs before bundle signing and ZIP/DMG creation. It does not
change the application identifier, permissions, version, existing ICNS reference,
Windows icon, or Electron version. Missing compiler outputs stop the build rather
than silently publishing an application without the new icon.

Each target architecture uses its own temporary compiler output. Existing asset
catalogs are not overwritten, and generated temporary files are cleaned up.

## Verification

```powershell
node --test scripts/mac-icon.test.mjs
npm run test:packaging
```

Local mock tests check plist preservation, fallback icons, Windows isolation,
compiler failures, output validation, and workflow integration. They do not
verify Apple's rendering. A successful macOS build confirms compilation and
embedding, not the final Dock appearance. Check Finder and Dock on a real Mac
when one is available; compare a current macOS release and an older one if
possible. A Windows artwork preview is not a native macOS screenshot.

The DMG volume icon uses the same branded `build/desktop-icon.icns` as the app's
fallback. `dmg.icon` applies only to the mounted volume; it does not control the
application's layered icon in Finder or Dock.
