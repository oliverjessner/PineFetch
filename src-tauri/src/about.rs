//! One host-owned About modal, including requests made before the frontend is ready.
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuEvent, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, Runtime};

const ABOUT_MENU_ID: &str = "app.about";

#[derive(Default)]
pub(crate) struct AboutState(AtomicBool);

impl AboutState {
    fn request<E>(&self, notify: impl FnOnce() -> Result<(), E>) -> Result<(), E> {
        // A missing listener or failed notification must not lose a startup request.
        self.0.store(true, Ordering::SeqCst);
        notify()
    }

    fn take(&self) -> bool {
        self.0.swap(false, Ordering::SeqCst)
    }
}

#[tauri::command]
pub(crate) fn take_about_request(state: tauri::State<'_, AboutState>) -> bool {
    state.take()
}

struct AboutMenuSlot<R: Runtime> {
    parent: Submenu<R>,
    index: usize,
    item: PredefinedMenuItem<R>,
}

fn collect_about_slots<R: Runtime>(
    parent: &Submenu<R>,
    label: &str,
    slots: &mut Vec<AboutMenuSlot<R>>,
) -> tauri::Result<()> {
    for (index, item) in parent.items()?.into_iter().enumerate() {
        match item {
            MenuItemKind::Submenu(submenu) => collect_about_slots(&submenu, label, slots)?,
            MenuItemKind::Predefined(item) if item.text()? == label => slots.push(AboutMenuSlot {
                parent: parent.clone(),
                index,
                item,
            }),
            _ => {}
        }
    }
    Ok(())
}

pub(crate) fn menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let menu = Menu::default(app)?;
    // Predefined IDs are unique per instance, and their native subtype is private.
    // Resolve the platform's own label rather than hardcoding an English menu title.
    let label = PredefinedMenuItem::about(app, None, None)?.text()?;
    let mut slots = Vec::new();
    for item in menu.items()? {
        if let MenuItemKind::Submenu(submenu) = item {
            collect_about_slots(&submenu, &label, &mut slots)?;
        }
    }
    if slots.len() != 1 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!(
                "Expected one default About menu item, found {}",
                slots.len()
            ),
        )
        .into());
    }
    let slot = slots.remove(0);
    let about = MenuItem::with_id(app, ABOUT_MENU_ID, slot.item.text()?, true, None::<&str>)?;
    // This fresh menu is not installed yet; retain every other native item and position.
    slot.parent.remove(&slot.item)?;
    slot.parent.insert(&about, slot.index)?;
    app.manage(about);
    Ok(menu)
}

fn request_about<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    app.state::<AboutState>()
        .request(|| app.emit_to("main", "about:requested", ()))
        .map_err(|error| error.to_string())?;
    let window = app
        .get_webview_window("main")
        .ok_or("Main window unavailable")?;
    #[cfg(target_os = "macos")]
    app.show().map_err(|error| error.to_string())?;
    window.unminimize().map_err(|error| error.to_string())?;
    window.show().map_err(|error| error.to_string())?;
    window.set_focus().map_err(|error| error.to_string())
}

pub(crate) fn on_menu_event<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    if event.id().as_ref() != ABOUT_MENU_ID {
        return;
    }
    if let Err(error) = request_about(app) {
        eprintln!("Could not open About: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::AboutState;

    #[test]
    fn startup_request_remains_pending_when_notification_fails() {
        let state = AboutState::default();
        assert_eq!(
            state.request(|| Err("frontend not ready")),
            Err("frontend not ready")
        );
        assert!(state.take());
        assert!(
            !state.take(),
            "A reload must not replay a consumed About request"
        );
    }

    #[test]
    fn request_is_pending_before_the_frontend_is_notified() {
        let state = AboutState::default();
        state
            .request(|| {
                assert!(
                    state.take(),
                    "An immediate frontend drain must observe the request"
                );
                Ok::<_, ()>(())
            })
            .unwrap();
        assert!(!state.take());
    }

    #[test]
    fn rapid_menu_requests_coalesce_until_the_frontend_drains_them() {
        let state = AboutState::default();
        for _ in 0..3 {
            state.request(|| Ok::<_, ()>(())).unwrap();
        }
        assert!(state.take());
        assert!(
            !state.take(),
            "Only one modal should open for coalesced requests"
        );
    }

    #[test]
    fn a_new_native_request_is_delivered_after_the_previous_one_was_consumed() {
        let state = AboutState::default();
        state.request(|| Ok::<_, ()>(())).unwrap();
        assert!(state.take());
        assert!(!state.take());
        state.request(|| Ok::<_, ()>(())).unwrap();
        assert!(state.take(), "A later native click must reopen About");
        assert!(!state.take());
    }

    #[test]
    fn concurrent_frontend_drains_deliver_one_pending_request_once() {
        let state = AboutState::default();
        state.request(|| Ok::<_, ()>(())).unwrap();
        let delivered = std::thread::scope(|scope| {
            let consumers: Vec<_> = (0..8).map(|_| scope.spawn(|| state.take())).collect();
            consumers
                .into_iter()
                .map(|consumer| consumer.join().unwrap())
                .filter(|delivered| *delivered)
                .count()
        });
        assert_eq!(delivered, 1);
        assert!(!state.take());
    }
}
