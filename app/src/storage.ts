// Small things this computer keeps between starts, in the web view's or browser's own storage.

export function recall(key: string): string | null {
  try {
    return localStorage.getItem(`openboard.${key}`);
  } catch {
    return null;
  }
}

export function remember(key: string, value: string) {
  try {
    localStorage.setItem(`openboard.${key}`, value);
  } catch {
    // A setting that isn't kept is no reason to fail.
  }
}
