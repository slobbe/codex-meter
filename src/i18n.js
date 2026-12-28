// Shared with modules that also run in the standalone tests.
let gettext = (message) => message;
let ngettext = (singular, plural, count) => (count === 1 ? singular : plural);

export function useExtensionTranslations(extension) {
    gettext = extension.gettext.bind(extension);
    ngettext = extension.ngettext.bind(extension);
}

export function resetExtensionTranslations() {
    gettext = (message) => message;
    ngettext = (singular, plural, count) => (count === 1 ? singular : plural);
}

export function _(message) {
    return gettext(message);
}

export function n_(singular, plural, count) {
    return ngettext(singular, plural, count);
}

// Mark a message for extraction; translate it when displayed.
export function N_(message) {
    return message;
}

export function format(message, ...values) {
    let nextIndex = 0;
    return message.replace(/%%|%(?:(\d+)\$)?[sd]/g, (token, position) => {
        if (token === "%%") return "%";
        return String(values[position === undefined ? nextIndex++ : Number(position) - 1]);
    });
}
