//! Quit in the Dock's menu, on macOS. The system then asks the app's delegate whether the app may end, and
//! ends it without closing its window, so the page would have no chance to save what is being typed. The
//! windowing library's delegate doesn't answer that question; this adds the answer.
//!
//! Written from Apple's documentation and only type-checked: nobody has tried it on a Mac yet.

use std::sync::OnceLock;

use objc2::ffi::class_addMethod;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Imp, Sel};
use objc2::{MainThreadMarker, msg_send, sel};
use objc2_app_kit::NSApplication;
use objc2_foundation::NSAppleEventManager;

const CANCEL: usize = 0;
const NOW: usize = 1;
/// `kAEQuitReason`: there when the user logs out, restarts or shuts down.
const REASON: u32 = u32::from_be_bytes(*b"why?");

static ASK: OnceLock<Box<dyn Fn() -> bool + Send + Sync>> = OnceLock::new();

/// Calls `ask` when the app is told to quit from outside. It answers whether the app stays for now, because
/// it closes by itself in a moment. Logging out isn't held up: a refusal would cancel it for every app.
pub fn before_quitting(ask: impl Fn() -> bool + Send + Sync + 'static) {
    let Some(main) = MainThreadMarker::new() else { return };
    let Some(delegate) = NSApplication::sharedApplication(main).delegate() else { return };
    let delegate: &AnyObject = (*delegate).as_ref();
    if ASK.set(Box::new(ask)).is_err() {
        return;
    }
    let answer: extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> usize = should_terminate;
    // SAFETY: the function has the signature that the types name: NSApplicationTerminateReply (NSUInteger)
    // for the object, the selector and the application. A class that has the method already keeps its own.
    unsafe {
        let answer = std::mem::transmute::<extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> usize, Imp>(answer);
        let class = std::ptr::from_ref(delegate.class()).cast_mut();
        class_addMethod(class, sel!(applicationShouldTerminate:), answer, c"Q@:@".as_ptr());
    }
}

extern "C-unwind" fn should_terminate(_delegate: &AnyObject, _question: Sel, _app: *mut AnyObject) -> usize {
    let event = NSAppleEventManager::sharedAppleEventManager().currentAppleEvent();
    let ends_session = event.is_some_and(|event| {
        // SAFETY: the method takes an AEKeyword, which is a 32-bit number, and answers a descriptor or nil.
        let reason: Option<Retained<AnyObject>> = unsafe { msg_send![&*event, attributeDescriptorForKeyword: REASON] };
        reason.is_some()
    });
    if !ends_session && ASK.get().is_some_and(|ask| ask()) { CANCEL } else { NOW }
}
