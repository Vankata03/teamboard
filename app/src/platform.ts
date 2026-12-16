/** The command key as macOS shows it, Ctrl elsewhere. */
export const IS_MAC = navigator.userAgent.includes("Mac");
export const MOD = IS_MAC ? "⌘" : "Ctrl+";

/** The platform's command modifier is down: ⌘ on macOS, Ctrl elsewhere. */
export const isMod = (event: KeyboardEvent | React.KeyboardEvent) => (IS_MAC ? event.metaKey : event.ctrlKey);
