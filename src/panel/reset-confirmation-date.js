import GLib from "gi://GLib";

export function formatResetConfirmationDate(value) {
    if (!value) return null;
    const timestamp = new Date(value).getTime();
    if (!Number.isFinite(timestamp)) return null;
    // Use LC_TIME, which can differ from the locale used by Intl in GJS.
    return GLib.DateTime.new_from_unix_local(Math.floor(timestamp / 1000))?.format("%x %X") ?? null;
}
