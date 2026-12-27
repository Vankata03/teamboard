//! The menu bar. The front end owns the commands (`app/src/commands.ts`): it sends the whole menu,
//! with each item's text, shortcut and state, through `set_menu` whenever any of it changes, and a
//! click comes back to it as a `menu` event carrying the item's id. When only text and state
//! changed, the items are updated in place; a new shape (another project in Go to Project) builds
//! the menu again.
//!
//! Keys are the page's: on Windows a shortcut is only shown, after a tab as Windows menus show
//! them, so one press can't run a command twice (once as the menu's accelerator, once as the web
//! view's keydown). On macOS and Linux the menu registers it, so the menu shows it the system's way.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::menu::{AboutMetadataBuilder, CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Runtime, State, Wry};

use crate::closing;

/// The menu bar as the front end describes it.
#[derive(Deserialize, Clone, PartialEq)]
pub struct Spec {
    menus: Vec<TopMenu>,
}

#[derive(Deserialize, Clone, PartialEq)]
struct TopMenu {
    title: String,
    items: Vec<Entry>,
}

#[derive(Deserialize, Clone, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Entry {
    Item {
        id: String,
        label: String,
        /// How the shortcut reads (`Ctrl+N`, `⌘N`).
        shortcut: Option<String>,
        /// The shortcut in Tauri's accelerator syntax, for the menus that register it.
        accelerator: Option<String>,
        enabled: bool,
        /// Null for a plain item; true or false for one with a check mark.
        checked: Option<bool>,
    },
    Separator,
    Submenu {
        title: String,
        enabled: bool,
        items: Vec<Entry>,
    },
    /// One of the system's own items: `about`, `quit`, `copy`, `minimize`…
    Native {
        role: String,
    },
}

enum Handle {
    Plain(MenuItem<Wry>),
    Check(CheckMenuItem<Wry>),
}

struct Built {
    spec: Spec,
    items: HashMap<String, Handle>,
    submenus: HashMap<String, Submenu<Wry>>,
}

/// The menu as last drawn.
#[derive(Default)]
pub struct MenuState(Mutex<Option<Built>>);

/// The menu's shape: what can't change in place.
fn shape(spec: &Spec) -> String {
    fn entries(items: &[Entry], out: &mut String) {
        for entry in items {
            match entry {
                Entry::Item { id, accelerator, checked, .. } => {
                    out.push_str(&format!("i:{id}:{accelerator:?}:{};", checked.is_some()));
                }
                Entry::Separator => out.push_str("-;"),
                Entry::Submenu { title, items, .. } => {
                    out.push_str(&format!("s:{title}["));
                    entries(items, out);
                    out.push(']');
                }
                Entry::Native { role } => out.push_str(&format!("n:{role};")),
            }
        }
    }
    let mut out = String::new();
    for menu in &spec.menus {
        out.push_str(&format!("m:{}[", menu.title));
        entries(&menu.items, &mut out);
        out.push(']');
    }
    out
}

/// An item's text: `&` stays a character, and on Windows the shortcut follows a tab.
fn text(label: &str, shortcut: Option<&str>) -> String {
    let label = label.replace('&', "&&");
    match shortcut {
        Some(shortcut) if cfg!(windows) => format!("{label}\t{shortcut}"),
        _ => label,
    }
}

fn accelerator(accelerator: Option<&str>) -> Option<&str> {
    if cfg!(windows) { None } else { accelerator }
}

/// Leaves the app as the window's own button does, so that what was just typed is saved. The system's item
/// would end it at once.
const QUIT: &str = "app-quit";

fn quit(app: &AppHandle) -> tauri::Result<MenuItem<Wry>> {
    let (text, keys) = match std::env::consts::OS {
        "windows" => ("Exit", None),
        "macos" => ("Quit OpenBoard", Some("Cmd+Q")),
        _ => ("Quit", None),
    };
    MenuItem::with_id(app, QUIT, text, true, keys)
}

fn native<R: Runtime>(app: &AppHandle<R>, role: &str) -> tauri::Result<Option<PredefinedMenuItem<R>>> {
    Ok(Some(match role {
        "about" => {
            let about = AboutMetadataBuilder::new()
                .name(Some("OpenBoard"))
                .version(Some(app.package_info().version.to_string()))
                .build();
            PredefinedMenuItem::about(app, Some("About OpenBoard"), Some(about))?
        }
        "services" => PredefinedMenuItem::services(app, None)?,
        "hide" => PredefinedMenuItem::hide(app, None)?,
        "hideOthers" => PredefinedMenuItem::hide_others(app, None)?,
        "showAll" => PredefinedMenuItem::show_all(app, None)?,
        "undo" => PredefinedMenuItem::undo(app, None)?,
        "redo" => PredefinedMenuItem::redo(app, None)?,
        "cut" => PredefinedMenuItem::cut(app, None)?,
        "copy" => PredefinedMenuItem::copy(app, None)?,
        "paste" => PredefinedMenuItem::paste(app, None)?,
        "selectAll" => PredefinedMenuItem::select_all(app, None)?,
        "minimize" => PredefinedMenuItem::minimize(app, None)?,
        "maximize" => PredefinedMenuItem::maximize(app, if cfg!(target_os = "macos") { Some("Zoom") } else { None })?,
        "fullscreen" => PredefinedMenuItem::fullscreen(app, None)?,
        _ => return Ok(None),
    }))
}

fn build(app: &AppHandle, spec: Spec) -> tauri::Result<(Menu<Wry>, Built)> {
    let mut built = Built { spec: spec.clone(), items: HashMap::new(), submenus: HashMap::new() };
    fn fill(app: &AppHandle, into: &Submenu<Wry>, items: &[Entry], built: &mut Built) -> tauri::Result<()> {
        for entry in items {
            match entry {
                Entry::Item { id, label, shortcut, accelerator: keys, enabled, checked } => {
                    let text = text(label, shortcut.as_deref());
                    let keys = accelerator(keys.as_deref());
                    let handle = match checked {
                        Some(checked) => {
                            Handle::Check(CheckMenuItem::with_id(app, id.as_str(), text, *enabled, *checked, keys)?)
                        }
                        None => Handle::Plain(MenuItem::with_id(app, id.as_str(), text, *enabled, keys)?),
                    };
                    match &handle {
                        Handle::Plain(item) => into.append(item)?,
                        Handle::Check(item) => into.append(item)?,
                    }
                    built.items.insert(id.clone(), handle);
                }
                Entry::Separator => into.append(&PredefinedMenuItem::separator(app)?)?,
                Entry::Submenu { title, enabled, items } => {
                    let submenu = Submenu::new(app, title.replace('&', "&&"), *enabled)?;
                    fill(app, &submenu, items, built)?;
                    into.append(&submenu)?;
                    built.submenus.insert(title.clone(), submenu);
                }
                Entry::Native { role } if role == "quit" => into.append(&quit(app)?)?,
                Entry::Native { role } => {
                    if let Some(item) = native(app, role)? {
                        into.append(&item as &dyn IsMenuItem<Wry>)?;
                    }
                }
            }
        }
        Ok(())
    }
    let menu = Menu::new(app)?;
    for top in &spec.menus {
        // On Windows Alt+F opens File; elsewhere the title is plain.
        let title = if cfg!(windows) { format!("&{}", top.title) } else { top.title.clone() };
        let submenu = Submenu::new(app, title, true)?;
        fill(app, &submenu, &top.items, &mut built)?;
        menu.append(&submenu)?;
    }
    Ok((menu, built))
}

/// Brings the drawn items to the spec's text and state; the shape is the same.
fn update(built: &mut Built, spec: Spec) -> tauri::Result<()> {
    fn walk(items: &[Entry], built: &Built) -> tauri::Result<()> {
        for entry in items {
            match entry {
                Entry::Item { id, label, shortcut, enabled, checked, .. } => match built.items.get(id) {
                    Some(Handle::Plain(item)) => {
                        item.set_text(text(label, shortcut.as_deref()))?;
                        item.set_enabled(*enabled)?;
                    }
                    Some(Handle::Check(item)) => {
                        item.set_text(text(label, shortcut.as_deref()))?;
                        item.set_enabled(*enabled)?;
                        item.set_checked(checked.unwrap_or(false))?;
                    }
                    None => {}
                },
                Entry::Submenu { title, enabled, items } => {
                    if let Some(submenu) = built.submenus.get(title) {
                        submenu.set_enabled(*enabled)?;
                    }
                    walk(items, built)?;
                }
                Entry::Separator | Entry::Native { .. } => {}
            }
        }
        Ok(())
    }
    for menu in &spec.menus {
        walk(&menu.items, built)?;
    }
    built.spec = spec;
    Ok(())
}

/// Draws the menu bar the front end describes.
#[tauri::command]
pub fn set_menu(app: AppHandle, state: State<'_, MenuState>, spec: Spec) -> Result<(), String> {
    let mut drawn = state.0.lock().map_err(|_| "the menu's state is broken")?;
    match drawn.as_mut() {
        Some(built) if built.spec == spec => Ok(()),
        Some(built) if shape(&built.spec) == shape(&spec) => update(built, spec).map_err(|error| error.to_string()),
        _ => {
            let (menu, built) = build(&app, spec).map_err(|error| error.to_string())?;
            app.set_menu(menu).map_err(|error| error.to_string())?;
            *drawn = Some(built);
            Ok(())
        }
    }
}

/// Hands a click to the main window, which runs the command with that id (and ignores the system
/// items' ids). Takes no lock: `set_menu` may hold it while it waits on the main thread.
pub fn on_event(app: &AppHandle, id: &str) {
    if id == QUIT {
        return closing::quit(app);
    }
    let _ = app.emit_to("main", "menu", id);
}

/// One item as the native menu has it, for end-to-end checks.
#[derive(Serialize)]
pub struct DrawnItem {
    id: String,
    text: String,
    enabled: bool,
    checked: Option<bool>,
}

/// The menu bar as drawn: top-level titles and every item the front end owns, read back from the
/// native menu. For end-to-end checks; debug builds only.
#[tauri::command]
pub fn menu_items(app: AppHandle, state: State<'_, MenuState>) -> Result<(Vec<String>, Vec<DrawnItem>), String> {
    if !cfg!(debug_assertions) {
        return Err("Only in debug builds.".into());
    }
    let drawn = state.0.lock().map_err(|_| "the menu's state is broken")?;
    let Some(built) = drawn.as_ref() else { return Ok((Vec::new(), Vec::new())) };
    let mut titles = Vec::new();
    if let Some(menu) = app.menu() {
        for item in menu.items().map_err(|error| error.to_string())? {
            if let Some(submenu) = item.as_submenu() {
                titles.push(submenu.text().map_err(|error| error.to_string())?);
            }
        }
    }
    let mut items = Vec::new();
    for (id, handle) in &built.items {
        let item = match handle {
            Handle::Plain(item) => DrawnItem {
                id: id.clone(),
                text: item.text().map_err(|error| error.to_string())?,
                enabled: item.is_enabled().map_err(|error| error.to_string())?,
                checked: None,
            },
            Handle::Check(item) => DrawnItem {
                id: id.clone(),
                text: item.text().map_err(|error| error.to_string())?,
                enabled: item.is_enabled().map_err(|error| error.to_string())?,
                checked: Some(item.is_checked().map_err(|error| error.to_string())?),
            },
        };
        items.push(item);
    }
    items.sort_by(|a, b| a.id.cmp(&b.id));
    Ok((titles, items))
}

/// Acts as a click on a menu item: native menus can't be clicked over the debugging protocol.
/// Debug builds only.
#[tauri::command]
pub fn menu_click(app: AppHandle, id: String) -> Result<(), String> {
    if !cfg!(debug_assertions) {
        return Err("Only in debug builds.".into());
    }
    on_event(&app, &id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(json: serde_json::Value) -> Spec {
        serde_json::from_value(json).expect("a spec")
    }

    #[test]
    fn text_and_state_keep_the_shape() {
        let item = |label: &str, enabled: bool| {
            serde_json::json!({"menus": [{"title": "View", "items": [
                {"kind": "item", "id": "sidebar", "label": label, "shortcut": "Ctrl+S", "accelerator": "Ctrl+KeyS", "enabled": enabled, "checked": null},
                {"kind": "separator"},
                {"kind": "submenu", "title": "Go to Project", "enabled": true, "items": []},
            ]}]})
        };
        assert_eq!(shape(&spec(item("Hide Sidebar", true))), shape(&spec(item("Show Sidebar", false))));
        let more = serde_json::json!({"menus": [{"title": "View", "items": [{"kind": "native", "role": "quit"}]}]});
        assert_ne!(shape(&spec(item("Hide Sidebar", true))), shape(&spec(more)));
    }

    #[test]
    fn text_shows_the_shortcut_on_windows_and_keeps_ampersands() {
        let shown = text("Go to R&D", Some("Alt+1"));
        if cfg!(windows) {
            assert_eq!(shown, "Go to R&&D\tAlt+1");
        } else {
            assert_eq!(shown, "Go to R&&D");
        }
        assert_eq!(text("Show Backups", None), "Show Backups");
    }
}
