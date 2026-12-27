//! The app icon the user picked in Settings › Icon: the bundled one, or one of ten black and white
//! styles in a light or a dark look (`icons/styles`). The choice belongs to this device, so it is a
//! file beside the workspace list rather than part of a store, and the shell reads it before the
//! window opens: the picked icon shows from the start.
//!
//! - Windows: the window's small and big icon, which the title bar, taskbar and Alt+Tab show.
//! - Linux: the window's icon, plus icon files for this user that the launcher and dock look up by
//!   the desktop entry's icon name (on Wayland a window can't carry an icon itself).
//! - macOS: the Dock icon while the app runs.

use std::path::{Path, PathBuf};

use tauri::{Manager, State, WebviewWindow};

use crate::App;

pub const DEFAULT: &str = "default";

macro_rules! icons {
    ($($id:literal),* $(,)?) => {
        /// Every icon but the bundled one, as 256-pixel PNGs.
        const STYLES: &[(&str, &[u8])] = &[$(($id, include_bytes!(concat!("../icons/styles/", $id, ".png")))),*];
    };
}

icons![
    "columns-light",
    "columns-dark",
    "roadmap-light",
    "roadmap-dark",
    "checkmark-light",
    "checkmark-dark",
    "stack-light",
    "stack-dark",
    "cycle-light",
    "cycle-dark",
    "forward-light",
    "forward-dark",
    "modules-light",
    "modules-dark",
    "progress-light",
    "progress-dark",
    "checklist-light",
    "checklist-dark",
    "focus-light",
    "focus-dark",
];

fn png_of(id: &str) -> Option<&'static [u8]> {
    if id == DEFAULT {
        return Some(include_bytes!("../icons/128x128@2x.png"));
    }
    STYLES.iter().find(|(each, _)| *each == id).map(|(_, bytes)| *bytes)
}

fn file(folder: &Path) -> PathBuf {
    folder.join("app-icon.txt")
}

/// The icon picked on this device; the default when none was, or when the file names none we know.
fn load(folder: &Path) -> String {
    std::fs::read_to_string(file(folder))
        .ok()
        .map(|text| text.trim().to_string())
        .filter(|id| png_of(id).is_some())
        .unwrap_or_else(|| DEFAULT.into())
}

fn save(folder: &Path, id: &str) -> Result<(), String> {
    std::fs::create_dir_all(folder)
        .and_then(|()| std::fs::write(file(folder), id))
        .map_err(|error| format!("The app icon couldn't be saved: {error}"))
}

#[tauri::command]
pub fn app_icon(app: State<'_, App>) -> String {
    load(&app.desk.folder)
}

/// Shows the icon at once and keeps it for the next start. Not `async`, so it runs on the main
/// thread, where AppKit and the window's icon must be set.
#[tauri::command]
pub fn set_app_icon(window: WebviewWindow, app: State<'_, App>, id: String) -> Result<(), String> {
    let png = png_of(&id).ok_or_else(|| format!("There is no app icon “{id}”."))?;
    platform::apply(&window, &id, png)?;
    save(&app.desk.folder, &id)
}

/// Shows the picked icon in a window that just opened, or moved to a screen of another scale. The
/// default needs nothing: the window comes with it.
pub fn restore(window: &WebviewWindow) {
    let id = load(&window.state::<App>().desk.folder);
    if id != DEFAULT
        && let Some(png) = png_of(&id)
        && let Err(message) = platform::apply(window, &id, png)
    {
        eprintln!("{message}");
    }
}

/// A square picture, 8-bit RGBA.
#[cfg(any(not(target_os = "macos"), test))]
struct Pixels {
    side: u32,
    rgba: Vec<u8>,
}

#[cfg(any(not(target_os = "macos"), test))]
impl Pixels {
    fn decode(bytes: &[u8]) -> Result<Pixels, String> {
        let mut reader = png::Decoder::new(std::io::Cursor::new(bytes)).read_info().map_err(|e| e.to_string())?;
        let mut rgba = vec![0; reader.output_buffer_size().ok_or("The icon is too large.")?];
        let info = reader.next_frame(&mut rgba).map_err(|e| e.to_string())?;
        if info.color_type != png::ColorType::Rgba
            || info.bit_depth != png::BitDepth::Eight
            || info.width != info.height
        {
            return Err("The icon isn't a square 8-bit RGBA picture.".into());
        }
        rgba.truncate(info.buffer_size());
        Ok(Pixels { side: info.width, rgba })
    }

    /// The picture at `side` pixels, each the average of what it covers. The system's own scaling
    /// drops pixels, which leaves a 16-pixel title bar icon ragged.
    fn resized(&self, side: u32) -> Pixels {
        let scale = f64::from(self.side) / f64::from(side);
        // For each new row or column: the old ones it covers, and how much of each.
        let spans: Vec<Vec<(u32, f64)>> = (0..side)
            .map(|at| {
                let (from, to) = (f64::from(at) * scale, f64::from(at + 1) * scale);
                (from.floor() as u32..(to.ceil() as u32).min(self.side))
                    .map(|old| (old, to.min(f64::from(old + 1)) - from.max(f64::from(old))))
                    .filter(|(_, covered)| *covered > 1e-9)
                    .collect()
            })
            .collect();
        let mut rgba = Vec::with_capacity((side * side * 4) as usize);
        for rows in &spans {
            for columns in &spans {
                let (mut color, mut alpha, mut area) = ([0.0; 3], 0.0, 0.0);
                for (y, height) in rows {
                    for (x, width) in columns {
                        let start = ((y * self.side + x) * 4) as usize;
                        let pixel = &self.rgba[start..start + 4];
                        let covered = width * height;
                        let weight = covered * f64::from(pixel[3]);
                        for (sum, value) in color.iter_mut().zip(pixel) {
                            *sum += f64::from(*value) * weight;
                        }
                        alpha += weight;
                        area += covered;
                    }
                }
                rgba.extend(color.map(|sum| if alpha > 0.0 { (sum / alpha).round() as u8 } else { 0 }));
                rgba.push((alpha / area).round() as u8);
            }
        }
        Pixels { side, rgba }
    }
}

#[cfg(windows)]
mod platform {
    use std::sync::Mutex;

    use tauri::WebviewWindow;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateIcon, DestroyIcon, HICON, ICON_BIG, ICON_SMALL, SendMessageW, WM_SETICON,
    };

    use super::Pixels;

    /// The icons the window shows now, small then big, to free once others replace them.
    static SHOWN: Mutex<[usize; 2]> = Mutex::new([0; 2]);

    /// Tauri's `set_icon` sets the small icon only; the taskbar and Alt+Tab show the big one.
    pub fn apply(window: &WebviewWindow, _: &str, png: &[u8]) -> Result<(), String> {
        let picture = Pixels::decode(png)?;
        let hwnd = window.hwnd().map_err(|error| error.to_string())?.0;
        let scale = window.scale_factor().map_err(|error| error.to_string())?;
        let mut shown = SHOWN.lock().map_err(|_| "the app's state is broken")?;
        for (index, (kind, points)) in [(ICON_SMALL, 16.0), (ICON_BIG, 32.0)].into_iter().enumerate() {
            let icon = icon(&picture.resized((points * scale).round() as u32))?;
            // SAFETY: `hwnd` is the live window's, and `icon` a handle just made.
            unsafe { SendMessageW(hwnd.cast(), WM_SETICON, kind as usize, icon as isize) };
            let before = std::mem::replace(&mut shown[index], icon as usize);
            if before != 0 {
                // SAFETY: made below by an earlier call, and the window no longer shows it.
                unsafe { DestroyIcon(before as HICON) };
            }
        }
        Ok(())
    }

    fn icon(picture: &Pixels) -> Result<HICON, String> {
        let bgra: Vec<u8> = picture.rgba.as_chunks::<4>().0.iter().flat_map(|p| [p[2], p[1], p[0], p[3]]).collect();
        // One bit per pixel, rows padded to 16 bits. All zero: the alpha channel decides.
        let mask = vec![0u8; (picture.side.div_ceil(16) * 2 * picture.side) as usize];
        let side = picture.side as i32;
        // SAFETY: both buffers hold `side` rows in the layout the arguments describe.
        let icon = unsafe { CreateIcon(std::ptr::null_mut(), side, side, 1, 32, mask.as_ptr(), bgra.as_ptr()) };
        if icon.is_null() { Err(std::io::Error::last_os_error().to_string()) } else { Ok(icon) }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use objc2::{AnyThread, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSCompositingOperation, NSImage};
    use objc2_foundation::{NSData, NSPoint, NSRect, NSSize};
    use tauri::WebviewWindow;

    /// Draws the tile on macOS's icon grid (824 of 1024, so it is as large as the icons beside it).
    /// The default is the bundle's own icon, which has that margin already.
    #[allow(deprecated)] // lockFocus: the drawing-handler form needs another crate for its block.
    pub fn apply(_: &WebviewWindow, id: &str, png: &[u8]) -> Result<(), String> {
        let main = MainThreadMarker::new().ok_or("The Dock icon can only be set on the main thread.")?;
        let image = if id == super::DEFAULT {
            None
        } else {
            let tile = NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(png)).ok_or("Unreadable icon.")?;
            let (side, inset) = (256.0, 256.0 * 100.0 / 1024.0);
            let canvas = NSImage::initWithSize(NSImage::alloc(), NSSize::new(side, side));
            let at = NSRect::new(NSPoint::new(inset, inset), NSSize::new(side - 2.0 * inset, side - 2.0 * inset));
            canvas.lockFocus();
            tile.drawInRect_fromRect_operation_fraction(at, NSRect::ZERO, NSCompositingOperation::SourceOver, 1.0);
            canvas.unlockFocus();
            Some(canvas)
        };
        // SAFETY: on the main thread, with an image or nil, which brings the bundle's icon back.
        unsafe { NSApplication::sharedApplication(main).setApplicationIconImage(image.as_deref()) };
        Ok(())
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    use std::path::{Path, PathBuf};

    use tauri::WebviewWindow;

    use super::Pixels;

    pub fn apply(window: &WebviewWindow, id: &str, png: &[u8]) -> Result<(), String> {
        let picture = Pixels::decode(png)?;
        // The files only matter to the launcher; the window's icon is worth setting without them.
        if let Some(theme) = icon_theme()
            && let Err(error) = write_files(&theme, id, &picture)
        {
            eprintln!("The launcher's icon couldn't be changed: {error}");
        }
        window
            .set_icon(tauri::image::Image::new_owned(picture.rgba, picture.side, picture.side))
            .map_err(|error| error.to_string())
    }

    fn icon_theme() -> Option<PathBuf> {
        let data = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).filter(|path| path.is_absolute());
        let data = data.or_else(|| Some(PathBuf::from(std::env::var_os("HOME")?).join(".local/share")))?;
        Some(data.join("icons/hicolor"))
    }

    /// This user's icon files win over the package's of the same size. The default takes them away.
    fn write_files(theme: &Path, id: &str, picture: &Pixels) -> std::io::Result<()> {
        for side in [32, 48, 64, 128, 256] {
            let folder = theme.join(format!("{side}x{side}/apps"));
            // The name Tauri's bundler gives the icon in the desktop entry: the program's.
            let path = folder.join("openboard-desktop.png");
            if id == super::DEFAULT {
                match std::fs::remove_file(&path) {
                    Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
                    _ => continue,
                }
            }
            std::fs::create_dir_all(&folder)?;
            let mut encoder = png::Encoder::new(std::fs::File::create(&path)?, side, side);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            encoder.write_header()?.write_image_data(&picture.resized(side).rgba)?;
        }
        // Desktops look at the theme folder's date to see that its icons changed.
        if theme.is_dir() {
            std::fs::File::open(theme)?.set_modified(std::time::SystemTime::now())?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_icon_decodes_and_scales() {
        assert_eq!(STYLES.len(), 20);
        for (id, _) in STYLES.iter().chain(&[(DEFAULT, [].as_slice())]) {
            let picture = Pixels::decode(png_of(id).unwrap()).unwrap();
            assert_eq!(picture.side, 256, "{id}");
            for side in [16, 20, 48] {
                let small = picture.resized(side);
                assert_eq!(small.rgba.len(), (side * side * 4) as usize, "{id}");
                // A tile: clear at the corner, solid in the middle.
                assert!(small.rgba[3] < 128, "{id} at {side}");
                assert_eq!(small.rgba[((side / 2 * side + side / 2) * 4 + 3) as usize], 255, "{id} at {side}");
            }
        }
    }

    #[test]
    fn scaling_averages_by_how_much_shows() {
        // Clear black beside solid white: half as solid, still white.
        let picture = Pixels { side: 2, rgba: [[0, 0, 0, 0], [255; 4], [0, 0, 0, 0], [255; 4]].concat() };
        assert_eq!(picture.resized(1).rgba, [255, 255, 255, 128]);
        assert_eq!(picture.resized(2).rgba, picture.rgba);
    }

    #[test]
    fn the_choice_is_kept_and_a_strange_one_is_the_default() {
        let folder = std::env::temp_dir().join(format!("openboard-icon-{}", uuid::Uuid::new_v4().simple()));
        assert_eq!(load(&folder), DEFAULT);
        save(&folder, "focus-dark").unwrap();
        assert_eq!(load(&folder), "focus-dark");
        std::fs::write(file(&folder), "no-such-icon").unwrap();
        assert_eq!(load(&folder), DEFAULT);
        std::fs::remove_dir_all(&folder).unwrap();
    }
}
